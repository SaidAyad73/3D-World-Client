/**
 * Wrist and finger bone retargeting from MediaPipe 21-point hand landmarks with palm collision guarding.
 */
import * as THREE from 'three';
import {FINGER_CHAINS} from './rigProfile.js';
import {fingerFlex} from './member5.js';
import {segmentHitsEllipsoid} from './armSafety.js';

const V=(x=0,y=0,z=0)=>new THREE.Vector3(x,y,z);
const rad=THREE.MathUtils.degToRad;
const unit=v=>v.lengthSq()>1e-12?v.normalize():null;
/**
 * Builds a proper right-handed palm basis quaternion from 21 hand landmarks (`+X` index, `+Y` middle knuckle).
 * @param points Array of 21 `THREE.Vector3` hand landmark positions.
 * @returns Normalized basis quaternion, or `null` when landmarks are missing or degenerate.
 */
export function palmBasis(points){
  if(!points||points.length!==21)return null;
  const y=unit(points[9].clone().sub(points[0]));
  if(!y)return null;
  const across=points[5].clone().sub(points[17]);
  const width=across.length();
  const x=unit(across.clone().addScaledVector(y,-across.dot(y)));
  if(!x||width<1e-6||Math.abs(across.clone().normalize().dot(y))>.93)return null;
  const z=unit(x.clone().cross(y));
  if(!z)return null;
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x,y,z)).normalize();
}
/**
 * Extracts validated hand landmark points and palm basis, preferring metric world coordinates over image space.
 * @param frame Adapted tracking frame containing `hands`, optional `handsWorld`, `handScores`, and `image`.
 * @param side Hand side label (`"Left"` or `"Right"`).
 * @returns Object `{ points, basis, mode }` where `mode` is `"world"` or `"image"`, or `null` when unavailable/low-score.
 */
export function handPoints(frame,side){
  const label=side.toLowerCase();
  const w=frame?.handsWorld?.[label],p=frame?.hands?.[label];
  const score=frame?.handScores?.[label];
  if(score!=null&&score<.5)return null;
  if(p?.length!==21)return null;
  const finite=a=>a?.length===21&&a.every(p=>[p.x,p.y,p.z].every(Number.isFinite));
  if(!finite(p))return null;
  const decode=(a,world)=>{
    const sx=(frame.image.mirrored?-1:1)*(world?1:frame.image.width);
    const sy=world?1:frame.image.height,sz=world?1:frame.image.width;
    const points=a.map(p=>V(p.x*sx,-p.y*sy,-p.z*sz));
    const palm=points[0].distanceTo(points[9]);
    if(palm<(world ? .018 : 7)||palm>(world ? .22 : Math.max(frame.image.width,frame.image.height)))return null;
    const basis=palmBasis(points);
    return basis?{points,basis,mode:world?'world':'image'}:null;
  };
  return (finite(w)?decode(w,true):null)||decode(p,false);
}
/**
 * Computes an exponential smoothing factor that speeds up for larger angular errors.
 * @param dt Elapsed time step in seconds.
 * @param angle Angular error in radians.
 * @param base Baseline convergence rate for small errors.
 * @param peak Maximum convergence rate for large deliberate motions.
 * @param scale Error angle in radians at which rate reaches `peak`.
 * @returns Blend factor in `[0, 1]`.
 */
export function adaptiveAlpha(dt,angle,base=13,peak=34,scale=.45){
  const rate=base+(peak-base)*Math.min(1,Math.max(0,angle/scale));
  return 1-Math.exp(-Math.max(0,dt)*rate);
}
/**
 * Clamps a target quaternion to stay within `max` radians of `rest`.
 * @param rest Reference rest-pose quaternion.
 * @param target Desired target quaternion.
 * @param max Maximum allowed angular deviation in radians.
 * @returns Clamped quaternion (or `target` unchanged if already within bounds).
 */
function clampRotation(rest,target,max){
  const angle=rest.angleTo(target);
  return angle>max?rest.clone().slerp(target,max/angle):target;
}
/** Retargets left/right wrists and finger chains with outlier rejection, hold caching, and torso palm guarding. */
export class HandRetargeter{
  /**
   * Indexes wrist and finger bone chains and extracts closed-hand targets from `GrabLeft`/`GrabRight` clips.
   * @param root Avatar root `THREE.Object3D`.
   * @param bones Canonical bone map produced by `resolveRig`.
   * @param clips Animation clip map containing grab clips.
   * @param safety Optional `ArmSafety` instance used to guard palms against torso penetration.
   */
  constructor(root,bones,clips,safety=null){
    this.root=root;this.safety=safety;this.entries=[];this.wrists=[];
    root.updateWorldMatrix(true,true);
    for(const side of ['Left','Right']){
      const hand=bones.get(side+'Hand'),index=bones.get(side+'Index'),
        middle=bones.get(side+'Middle'),pinky=bones.get(side+'Pinky');
      let wrist=null;
      if(hand&&index&&middle&&pinky){
        const p=Array.from({length:21},()=>V());
        for(const [i,b] of [[5,index],[9,middle],[17,pinky]])p[i]=hand.worldToLocal(b.getWorldPosition(V()));
        const basis=palmBasis(p);
        if(basis) {
          wrist={side,bone:hand,basis,forearm:bones.get(side+"ForeArm"),rest:hand.quaternion.clone(),q:hand.quaternion.clone(),active:false};
          this.wrists.push(wrist);
        }
      }
      const clip=clips.get('Grab'+side);
      for(const {name,points} of FINGER_CHAINS){
        for(const [i,suffix] of ['', 'Tip', '3'].entries()){
          const bone=bones.get(side+name+suffix);
          const track=bone&&clip?.tracks.find(t=>t.name===bone.name+'.quaternion');
          if(!track)continue;
          const closed=new THREE.Quaternion().fromArray(track.createInterpolant().evaluate(clip.duration)).normalize();
          const child=bone.children.find(b=>b.isBone&&b.position.lengthSq()>1e-10);
          const rest=bone.quaternion.clone();
          const axis=child?child.position.clone().normalize().applyQuaternion(rest):null;
          this.entries.push({side,name,points,i,bone,child,axis,wrist,rest,closed,q:rest.clone(),active:false});
        }
      }
    }
    this.activeCount=0;this.wristCount=0;this.worldCount=0;this.constraints=0;
    this.heldWristCount=0;this.heldFingerCount=0;
    this.handHoldSeconds=.18;this.adaptive=true;
    this.resetInput();
  }
  /** Clears cached hand observations, timestamps, and pending orientation outlier checks. */
  resetInput(){
    this.handCache=new Map();this.lastFrame=null;this.rawHands=new Map();this.inputKey=null;
    this.lastGood=new Map();this.pendingBasis=new Map();
  }
  /**
   * Filters incoming hand observations with outlier rejection and bounded hold caching during brief occlusions.
   * @param frame Current adapted tracking frame, or `null`.
   * @param dt Elapsed time step in seconds.
   * @returns Map from `"Left"`/`"Right"` to usable hand data tagged with `held` boolean.
   */
  inputs(frame,dt){
    if(!frame){this.resetInput();return new Map();}
    const key=[frame.source,frame.image.mirrored,frame.image.swapPoseSides,frame.image.width,frame.image.height].join(':');
    if(key!==this.inputKey||(this.lastFrame&&frame.timestamp<this.lastFrame.timestamp)){
      this.resetInput();this.inputKey=key;
    }
    if(frame!==this.lastFrame){
      this.rawHands=new Map();
      for(const side of ['Left','Right']){
        const h=handPoints(frame,side),prior=this.lastGood.get(side),pending=this.pendingBasis.get(side);
        // Reject an isolated large orientation discontinuity. A confirming
        // second measurement passes; no indefinite freezing or fake landmarks.
        if(h&&prior&&frame.timestamp>prior.timestamp&&frame.timestamp-prior.timestamp<=250&&
           h.basis.angleTo(prior.data.basis)>rad(100)&&
           !(pending&&frame.timestamp-pending.timestamp<=250&&h.basis.angleTo(pending.data.basis)<rad(40))){
          this.pendingBasis.set(side,{data:h,timestamp:frame.timestamp});
          // One rejected observation is treated as missing, using bounded cache.
          this.rawHands.set(side,null);
        }else{
          this.pendingBasis.delete(side);this.rawHands.set(side,h);
          if(h)this.lastGood.set(side,{data:h,timestamp:frame.timestamp});
        }
      }
      this.lastFrame=frame;
    }
    const effective=new Map();
    for(const side of ['Left','Right']){
      const measured=this.rawHands.get(side);
      if(measured){
        this.handCache.set(side,{data:measured,age:0,timestamp:frame.timestamp});
        effective.set(side,{...measured,held:false});
      }else{
        const c=this.handCache.get(side);
        if(c)c.age=Math.max(c.age+Math.max(0,dt),(frame.timestamp-c.timestamp)/1000);
        if(frame.bodyDetected&&c&&c.age<=this.handHoldSeconds){
          effective.set(side,{...c.data,held:true});
        }else this.handCache.delete(side);
      }
    }
    return effective;
  }
  /**
   * Smoothly blends a bone entry toward `target` (or back toward the animation pose when `null`).
   * @param e Internal wrist or finger bone entry.
   * @param target Target local quaternion, or `null` to relax to animation pose.
   * @param alpha Fallback exponential blend factor.
   * @param dt Elapsed time step in seconds.
   * @param held When `true`, disables adaptive speed-up to keep cached holds steady.
   */
  blend(e,target,alpha,dt,held=false){
    if(target){
      if(!e.active)e.q.copy(e.bone.quaternion);
      const error=e.q.angleTo(target);
      let blend=this.adaptive&&!held?adaptiveAlpha(dt,error):alpha;
      // Limit large measured wrist steps before collision correction; safety
      // may still need a sharper correction to keep the hand outside torso.
      if(this.adaptive&&!held&&e.basis&&error>1e-6)
        blend=Math.min(blend,rad(1500)*Math.max(0,dt)/error);
      e.q.slerp(target,blend).normalize();e.active=true;
      e.bone.quaternion.copy(e.q);
    }else if(e.active){
      const base=e.bone.quaternion.clone();
      e.q.slerp(base,alpha).normalize();e.bone.quaternion.copy(e.q);
      if(e.q.angleTo(base)<.003){e.bone.quaternion.copy(base);e.active=false;}
    }
    e.bone.updateWorldMatrix(true,true);
  }
  /**
   * Rotates a retargeted wrist back toward the forearm direction if the palm proxy intersects torso volumes.
   * @param e Wrist entry containing bone, basis, forearm reference, and cached quaternion.
   */
  guardPalm(e){
    const safety=this.safety,T=safety?.torso;
    if(!T||!e.active)return;
    const start=safety.point(e.bone),rootInv=this.root.getWorldQuaternion(new THREE.Quaternion()).invert();
    const direction=()=>V(0,1,0).applyQuaternion(e.basis)
      .applyQuaternion(e.bone.getWorldQuaternion(new THREE.Quaternion())).applyQuaternion(rootInv).normalize();
    const safe=()=>!T.volumes.some(v=>segmentHitsEllipsoid(start,start.clone().addScaledVector(direction(),T.width*.33),v,T.width*.09));
    if(safe())return;
    this.constraints++;
    // Previous arm guard ensures this forearm-continuation capsule is safe.
    // Rotate the hand back toward that direction, keeping its existing twist.
    const from=e.bone.quaternion.clone(),parentInv=e.bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
    const rootQ=this.root.getWorldQuaternion(new THREE.Quaternion());
    const a=direction().applyQuaternion(rootQ).applyQuaternion(parentInv);
    const b=start.clone().sub(safety.point(e.forearm)).normalize().applyQuaternion(rootQ).applyQuaternion(parentInv);
    const fallback=new THREE.Quaternion().setFromUnitVectors(a,b).multiply(from).normalize();
    for(let i=1;i<=12;i++){
      e.bone.quaternion.copy(from).slerp(fallback,i/12);
      e.bone.updateWorldMatrix(true,true);
      if(safe())break;
    }
    e.q.copy(e.bone.quaternion);
  }
  /**
   * Updates wrist and finger bone transforms from the latest hand tracking frame and active hold states.
   * @param frame Adapted v1 tracking frame, or `null` when stale/missing.
   * @param dt Elapsed time step in seconds.
   * @param heldSide Active held side string, `Set` of held sides, or `null`.
   * @param fingerModes Optional map of side name to live grip mode (`"pinch"` or `"fist"`).
   */
  update(frame,dt,heldSide,fingerModes=null){
    const alpha=1-Math.exp(-Math.max(0,dt)*18);
    this.activeCount=0;this.wristCount=0;this.worldCount=0;this.constraints=0;
    this.heldWristCount=0;this.heldFingerCount=0;
    const data=this.inputs(frame,dt);
    const rootQ=this.root.getWorldQuaternion(new THREE.Quaternion());
    for(const e of this.wrists){
      const h=data.get(e.side);
      let target=null;
      if(h){
        const inv=e.bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
        target=inv.multiply(rootQ).multiply(h.basis).multiply(e.basis.clone().invert()).normalize();
        // Hand-local swing/twist bound prevents flipped / extreme wrists.
        const limited=clampRotation(e.rest,target,rad(125));
        if(limited!==target)this.constraints++;
        target=limited;if(h.held)this.heldWristCount++;else{this.wristCount++;if(h.mode==='world')this.worldCount++;}
      }
      this.blend(e,target,alpha,dt,h?.held);
      this.guardPalm(e);
    }
    const cache=new Map();
    for(const e of this.entries){
      // Typed live grips keep the measured fingers (including a pinch with
      // extended middle/ring/pinky). Only legacy/manual holds force the clip.
      const mode=fingerModes?.get(e.side);
      const liveGrip=mode==='pinch'||mode==='fist';
      if(!liveGrip)e.liveGripQ=null;
      e.liveFallback=false;
      if(!liveGrip&&heldSide instanceof Set && heldSide.has(e.side)){
        // The authored grip target is applied independently to ALL held sides.
        // Retarget wrist normally; keep fingers outside measured error counts.
        if(!e.grabQ)e.grabQ=e.bone.quaternion.clone();
        e.grabQ.slerp(e.closed,alpha).normalize();
        e.bone.quaternion.copy(e.grabQ);e.bone.updateWorldMatrix(true,true);
        e.q.copy(e.grabQ);e.active=false;
        continue;
      }
      if(e.grabQ){e.q.copy(e.grabQ);e.grabQ=null;e.active=true;}
      if(!liveGrip&&e.side===heldSide){
        e.active=false;e.q.copy(e.bone.quaternion);
        continue;
      }
      const h=data.get(e.side);
      let target=null;
      if(h&&e.wrist&&e.axis){
        const d=unit(h.points[e.points[e.i+1]].clone().sub(h.points[e.points[e.i]]));
        if(d){
          // Express the observed segment in its palm frame, then in the
          // actual (possibly wrist-constrained) avatar hand's world frame.
          d.applyQuaternion(h.basis.clone().invert())
            .applyQuaternion(e.wrist.basis)
            .applyQuaternion(e.wrist.bone.getWorldQuaternion(new THREE.Quaternion()))
            .applyQuaternion(e.bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert())
            .normalize();
          target=new THREE.Quaternion().setFromUnitVectors(e.axis,d).multiply(e.rest).normalize();
          const limit=rad(e.i===0?(e.name==='Thumb'?100:105):115);
          const limited=clampRotation(e.rest,target,limit);
          if(limited!==target)this.constraints++;
          target=limited;
        }
      }
      // Atlas lacks some endpoint bones and old fixtures can be degenerate;
      // use independent flexion angles for joints that cannot be aimed.
      if(!target&&frame?.hands){
        const key=e.side+e.name;
        if(!cache.has(key))cache.set(key,fingerFlex(frame.hands[e.side.toLowerCase()],e.points,frame.image.width,frame.image.height));
        const f=cache.get(key);
        if(f&&(!e.wrist||h))target=e.rest.clone().slerp(e.closed,f[e.i]);
      }
      if(liveGrip){
        if(target&&h&&!h.held)e.liveGripQ=target.clone();
        // The producer still owns the hold, e.g. during a brief occlusion.
        // Don't invent a fist during a pinch or count fallback as a measurement.
        if(!target){target=e.liveGripQ??(mode==='fist'?e.closed:e.rest);e.liveFallback=true;}
      }
      if(target){if(h?.held||e.liveFallback)this.heldFingerCount++;else this.activeCount++;}
      this.blend(e,target,alpha,dt,h?.held||e.liveFallback);
    }
  }
}
