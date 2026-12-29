/**
 * Direction-based upper-arm and forearm bone retargeting with torso collision guarding and emergency fallback.
 */
import * as THREE from 'three';
import { ARM_CHAINS, segmentDirection } from './tracking.js';
import {ArmSafety} from './armSafety.js';
import {adaptiveAlpha} from './handRetargeting.js';

/** Direction retargeting: MediaPipe world vectors or 2D COCO fallback.
 * Compute each desired segment in the current parent coordinate system.
 * Keep a rest-pose quaternion and rotate its rest direction onto the target.
 */
/** Retargets left/right arm bone orientations from tracking vectors while enforcing `ArmSafety` constraints. */
export class ArmRetargeter {
  /**
   * Builds retargeting entries for left and right upper/lower arm segments and initializes `ArmSafety`.
   * @param root Avatar root `THREE.Object3D`.
   * @param bones Canonical bone map produced by `resolveRig`.
   * @param confidence Minimum keypoint confidence threshold required to drive a segment.
   * @throws {Error} When a required parent-child arm bone chain is missing or disconnected.
   */
  constructor(root,bones,confidence=.5){
    this.root=root; this.confidence=confidence;
    this.entries=ARM_CHAINS.flatMap(({side,bones:names,indices})=>
      [0,1].map(i=>{
        const bone=bones.get(names[i]), child=bones.get(names[i+1]);
        if(!bone || !child || child.parent!==bone) throw Error(`Invalid chain: ${names[i]} -> ${names[i+1]}`);
        const rest=bone.quaternion.clone();
        const restAxis=child.position.clone().normalize().applyQuaternion(rest);
        return {side,index:i,bone,child,rest,restAxis,from:indices[i],to:indices[i+1],q:rest.clone(),wasActive:false};
      })
    );
    this.activeCount=0;this.safety=new ArmSafety(root,bones);this.adaptive=true;
  }
  /**
   * Rotates a bone entry's current orientation onto a corrected root-local direction, preserving twist.
   * @param e Internal arm segment entry (`bone`, `child`, `q`, `wasActive`).
   * @param direction Desired unit direction in root-local space.
   * @param rootQ Current world quaternion of the avatar root.
   */
  applyDirection(e,direction,rootQ){
    const actual=this.safety.point(e.child).sub(this.safety.point(e.bone)).normalize();
    const inv=e.bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
    const a=actual.applyQuaternion(rootQ).applyQuaternion(inv);
    const b=direction.clone().applyQuaternion(rootQ).applyQuaternion(inv);
    e.bone.quaternion.premultiply(new THREE.Quaternion().setFromUnitVectors(a,b)).normalize();
    if(e.wasActive)e.q.copy(e.bone.quaternion);
    e.bone.updateWorldMatrix(true,true);
  }
  /**
   * Forces both segments of an arm into a deterministic lateral open-arm pose when no safe direction is found.
   * @param side Arm side label (`"Left"` or `"Right"`).
   * @param rootQ Current world quaternion of the avatar root.
   */
  emergencyArm(side,rootQ){
    const [u,f]=this.entries.filter(e=>e.side===side);
    const T=this.safety.torso,out=T.x.clone().multiplyScalar(side==='Left'?1:-1);
    // When the search is boxed in, move the BOTH joints into a deterministic
    // lateral open-arm fallback. Test the final proxy again.
    this.applyDirection(u,out,rootQ);
    this.applyDirection(f,out,rootQ);
    const s=this.safety.point(u.bone),e=this.safety.point(f.bone),w=this.safety.point(f.child);
    if(this.safety.hits(s,e,0)||this.safety.hits(e,w,1))this.safety.stats.unresolved++;
  }
  /**
   * Updates left and right arm bones from the tracking frame, blending smoothly and enforcing safety guards.
   * @param frame Validated v1 tracking frame, or `null` to relax back toward the animation clip pose.
   * @param dt Elapsed time step in seconds.
   * @param excludedSide Optional side (`"Left"` or `"Right"`) left to animation clip playback.
   */
  update(frame,dt,excludedSide=null){
    const rootQ=this.root.getWorldQuaternion(new THREE.Quaternion());
    const alpha=1-Math.exp(-Math.max(0,dt)*14); // presentation blend, NOT One Euro
    this.activeCount=0;
    this.safety.begin();
    let upper=null,blocked=false;
    for(const e of this.entries){
      // Mixer has already evaluated the clip for this frame.
      const base=e.bone.quaternion.clone();
      const v=frame && e.side!==excludedSide ? segmentDirection(frame,e.from,e.to,this.confidence):null;
      if(v){
        const desired=new THREE.Vector3(...v).applyQuaternion(rootQ);
        const inv=e.bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
        desired.applyQuaternion(inv).normalize();
        const target=new THREE.Quaternion().setFromUnitVectors(e.restAxis,desired).multiply(e.rest).normalize();
        if(!e.wasActive) e.q.copy(base);
        e.q.slerp(target,this.adaptive?adaptiveAlpha(dt,e.q.angleTo(target),11,27,.45):alpha); e.bone.quaternion.copy(e.q);
        e.wasActive=true; this.activeCount++;
      }else if(e.wasActive){
        e.q.slerp(base,alpha); e.bone.quaternion.copy(e.q);
        if(e.q.angleTo(base)<.003){e.bone.quaternion.copy(base);e.wasActive=false;}
      }
      // Elbow solve must see the final guarded upper arm transform.
      e.bone.updateWorldMatrix(true,true);
      const start=this.safety.point(e.bone),end=this.safety.point(e.child);
      const length=start.distanceTo(end),desired=end.clone().sub(start).normalize();
      const result=this.safety.choose({side:e.side,index:e.index,start,length,desired,upper,fallback:null});
      // Correct the ACTUAL interpolated direction, not only the target:
      // otherwise slerp can sweep through the torso between frames.
      if(result.changed)this.applyDirection(e,result.direction,rootQ);
      if(e.index===0){upper=this.safety.point(e.child).sub(this.safety.point(e.bone)).normalize();blocked=!result.safe;}
      else if(blocked||!result.safe)this.emergencyArm(e.side,rootQ);
    }
  }
}
