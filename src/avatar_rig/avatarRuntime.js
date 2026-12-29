/**
 * Runtime wrapper around a skinned humanoid GLB combining clip animations with live arm/hand retargeting.
 */
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {ArmRetargeter} from './retargeting.js';
import {validateFrame} from './tracking.js';
import {resolveRig} from './rigProfile.js';
import {HandRetargeter} from './handRetargeting.js';

/** Animation clip names that must exist in the loaded avatar GLB. */
export const REQUIRED_CLIPS=['Idle','Walk','GrabLeft','GrabRight','InteractLeft','InteractRight'];
/** Loads an avatar GLB from `url` and initializes an `AvatarRuntime`. */
export async function loadAvatar(url='/assets/avatar.glb'){
  const gltf=await new GLTFLoader().loadAsync(url);
  return new AvatarRuntime(gltf.scene,gltf.animations);
}
/** Manages animation mixer playback, live control overlays, and guarded pose/hand retargeting. */
export class AvatarRuntime {
  constructor(root,clips,{clock=()=>performance.now(),adaptive=true}={}){
    this.clock=clock;
    this.root=root; this.rawBones=new Map(); this.skinCount=0;
    root.traverse(o=>{if(o.isBone)this.rawBones.set(o.name,o); if(o.isSkinnedMesh){this.skinCount++;o.frustumCulled=false;}});
    if(!this.skinCount) throw Error('No skinned mesh in GLB.');
    const rig=resolveRig(this.rawBones);this.bones=rig.bones;this.rigKind=rig.kind;
    this.clips=new Map(clips.map(c=>[c.name,c]));
    for(const n of REQUIRED_CLIPS)if(!this.clips.has(n))throw Error('Missing animation clip '+n);
    this.retargeter=new ArmRetargeter(root,this.bones);
    this.handRetargeter=new HandRetargeter(root,this.bones,this.clips,this.retargeter.safety);
    this.handRetargeter.adaptive=adaptive;this.retargeter.adaptive=adaptive;
    // Keep animation-only pose separate from manual overrides. A mixer can
    // skip re-writing a constant property; never use last frame's override
    // as the fallback animation pose.
    this.animationPose=new Map([...this.rawBones.values()].map(b=>[b,b.quaternion.clone()]));
    this.animationPositions=new Map([...this.rawBones.values()].map(b=>[b,b.position.clone()]));
    this.liveMode=false;this.walkOverlay=false;this.walkTime=0;this.liveHeldSides=null;this.liveFingerModes=new Map();
    const legBones=new Set(['Left','Right'].flatMap(s=>['UpperLeg','LowerLeg','Foot'].map(n=>this.bones.get(s+n))));
    this.walkTracks=this.clips.get('Walk').tracks.flatMap(t=>{
      const [boneName,property]=t.name.split(/\.(?=[^.]+$)/);
      const bone=this.rawBones.get(boneName);
      if((property==='quaternion'&&legBones.has(bone))||(property==='position'&&bone===this.bones.get('Hips')))
        return [{bone,property,interp:t.createInterpolant()}];
      return [];
    });
    this.mixer=new THREE.AnimationMixer(root);
    this.active=null; this.state='idle'; this.hand='Right'; this.frame=null; this.frameReceived=0;
    this.setState('idle');
  }
  setState(state,hand='Right'){
    if(!['idle','move','grab','interact'].includes(state))throw Error('Unknown animation state '+state);
    if(!['Left','Right'].includes(hand))throw Error('Invalid hand');
    const clip=state==='idle'?'Idle':state==='move'?'Walk':(state==='grab'?'Grab':'Interact')+hand;
    if(this.active?.getClip().name===clip){this.state=state;this.hand=hand;return;}
    const next=this.mixer.clipAction(this.clips.get(clip));
    next.reset().setEffectiveTimeScale(1).setEffectiveWeight(1);
    const loop=state==='idle'||state==='move';
    next.setLoop(loop?THREE.LoopRepeat:THREE.LoopOnce,loop?Infinity:1);
    next.clampWhenFinished=!loop; next.play();
    if(this.active)next.crossFadeFrom(this.active,.22,false);
    this.active=next; this.state=state; this.hand=hand;
  }
  /** Accept commands from Member 6. This controls appearance only, never navigation or object state. */
  command(event){
    if(!event || (event.schemaVersion!==undefined&&event.schemaVersion!==1))throw Error('Unsupported command schema');
    const {action,hand='right',confidence=1}=event;
    if(!Number.isFinite(confidence)||confidence<0||confidence>1)throw Error('Invalid confidence');
    if(confidence<.5 && action!=='release')return false;
    this.liveMode=false;this.walkOverlay=false;this.liveHeldSides=null;this.liveFingerModes=new Map();
    const side=hand==='left'?'Left':(hand==='right'||hand===null)?'Right':null;
    if(!side)throw Error('hand must be left or right');
    this.setState(action==='release'?'idle':action,side);
    return true;
  }
  setLiveControl({holding,moving,hand='right',heldSides,fingerModes={}}){
    this.liveMode=true;
    this.liveHeldSides=Array.isArray(heldSides)?new Set(holding?heldSides.filter(s=>s==='left'||s==='right').map(s=>s==='left'?'Left':'Right'):[]):null;
    // A missing hand observation can omit the mode before the producer's
    // safety timeout. Keep the last known mode only for still-held sides.
    const nextModes=new Map();
    for(const side of this.liveHeldSides??(holding?[hand==='left'?'Left':'Right']:[])){
      const mode=fingerModes[side.toLowerCase()]??this.liveFingerModes.get(side);
      if(mode==='pinch'||mode==='fist')nextModes.set(side,mode);
    }
    this.liveFingerModes=nextModes;
    const overlay=holding&&moving;
    if(overlay&&!this.walkOverlay)this.walkTime=0;
    this.walkOverlay=overlay;
    this.setState(holding?'grab':moving?'move':'idle',hand==='left'?'Left':'Right');
  }
  setTracking(frame){
    if(frame===null)this.handRetargeter.resetInput();
    this.frame=frame===null?null:validateFrame(frame);
    this.frameReceived=this.clock();
  }
  update(dt){
    for(const [bone,q] of this.animationPose)bone.quaternion.copy(q);
    for(const [bone,p] of this.animationPositions)bone.position.copy(p);
    this.mixer.update(dt);
    for(const [bone,q] of this.animationPose)q.copy(bone.quaternion);
    for(const [bone,p] of this.animationPositions)p.copy(bone.position);
    if(this.walkOverlay){
      const duration=this.clips.get('Walk').duration;
      this.walkTime=(this.walkTime+dt)%duration;
      for(const {bone,property,interp} of this.walkTracks){
        bone[property].fromArray(interp.evaluate(this.walkTime));
        if(property==='quaternion')bone.quaternion.normalize();
      }
    }
    this.root.updateWorldMatrix(true,true);
    const usable=this.frame && this.clock()-this.frameReceived<=750 ? this.frame:null;
    const held=(this.state==='grab'||this.state==='interact')?this.hand:null;
    // A real pose continues to drive the grabbing arm; fingers keep the pose.
    // In legacy/manual demo keep the reach animation priority as before.
    const excluded=this.liveMode&&usable?.source==='mediapipe'?null:held;
    this.retargeter.update(usable,dt,excluded);
    this.handRetargeter.update(usable&&this.clock()-this.frameReceived<=250?usable:null,dt,this.liveMode&&this.liveHeldSides!==null?this.liveHeldSides:held,this.liveMode?this.liveFingerModes:null);
  }
}
