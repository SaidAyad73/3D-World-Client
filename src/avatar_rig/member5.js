import {CoordinateCalibrator} from './calibration.js';
/** Exact Member 5 v1.0 transport adapter. The supplied Python tracker uses
 * mirrored MediaPipe 33-point poses and separate 21-point hands, NOT YOLO.
 * Legacy COCO demo remains supported for independent testing.
 */
/** Index mapping from MediaPipe 33-point pose landmarks to canonical 17-point COCO order. */
export const MP_TO_COCO=[0,2,5,7,8,11,12,13,14,15,16,23,24,25,26,27,28];
const SIDES=[0,2,1,4,3,6,5,8,7,10,9,12,11,14,13,16,15];
const finite=Number.isFinite;
const clamp=(x,l=0,h=1)=>Math.max(l,Math.min(h,x));
const validPoint=p=>p&&[p.x,p.y,p.z].every(finite);
const validArray=(a,n)=>Array.isArray(a)&&(a.length===0||a.length===n);
/**
 * Validates a Member 5 v1.0 `landmarks` or `control` message and throws on malformed fields.
 * @param m Raw parsed JSON message from the tracking WebSocket.
 * @returns Validated message object.
 * @throws {Error} On wrong version, negative/non-finite timestamp, malformed arrays/points/visibility, or invalid control fields.
 */
export function validateMember5(m){
  if(!m||m.version!=='1.0'||!finite(m.timestamp)||m.timestamp<0)
    throw Error('Expected Member 5 v1.0 message with nonnegative timestamp.');
  if(m.type==='landmarks'){
    if(!validArray(m.pose,33)||!validArray(m.pose_world,33)||
       !validArray(m.hands?.left,21)||!validArray(m.hands?.right,21))throw Error('Expected body 33/0 and hand 21/0 landmarks.');
    if(![...m.pose,...m.pose_world,...m.hands.left,...m.hands.right].every(validPoint))
      throw Error('Landmark coordinates must be finite.');
    if(m.hands_world!=null&&(!['left','right'].every(s=>validArray(m.hands_world[s],21)&&m.hands_world[s].every(validPoint))))throw Error('Malformed hand world landmarks.');
    if(m.hand_scores!=null&&(!['left','right'].every(s=>finite(m.hand_scores[s])&&m.hand_scores[s]>=0&&m.hand_scores[s]<=1)))throw Error('Malformed hand scores.');
    if(m.image_size!=null&&(![m.image_size.width,m.image_size.height].every(n=>finite(n)&&n>0)))throw Error('Malformed image size.');
    if(m.pose.some(p=>p.visibility!==null&&p.visibility!==undefined&&(!finite(p.visibility)||p.visibility<0||p.visibility>1)))
      throw Error('Visibility must be in [0,1] or null.');
  }else if(m.type==='control'){
    if(!['move','grab','release','idle'].includes(m.action)||
       ![null,'left','right'].includes(m.hand)||
       typeof m.tracking_ok!=='boolean'||typeof m.grabbing!=='boolean'||
       !finite(m.confidence)||m.confidence<0||m.confidence>1||
       ![m.direction?.x,m.direction?.y,m.direction?.z].every(x=>finite(x)&&Math.abs(x)<=1))
      throw Error('Malformed control event.');
  }else throw Error('Unknown Member 5 message type.');
  return m;
}
/** Default camera dimensions and mirroring assumptions for incoming tracking frames. */
export const DEFAULT_CAMERA={width:640,height:480,mirrored:true,swapPoseSides:true};
/**
 * Converts a validated Member 5 `landmarks` message into the internal v1 17-point frame format.
 * @param message Validated Member 5 `landmarks` payload.
 * @param options Optional camera overrides (`width`, `height`, `mirrored`, `swapPoseSides`).
 * @returns Adapted v1 tracking frame with COCO keypoints, optional world keypoints, and hand landmarks.
 * @throws {Error} When `message` is not a valid `landmarks` message or camera options are invalid.
 */
export function adaptLandmarks(message,options={}){
  const m=validateMember5(message);
  if(m.type!=='landmarks')throw Error('Expected landmarks message.');
  const image={...DEFAULT_CAMERA,...options,...(m.image_size||{})};
  if(!finite(image.width)||image.width<=0||!finite(image.height)||image.height<=0||
      typeof image.mirrored!=='boolean'||typeof image.swapPoseSides!=='boolean')throw Error('Invalid camera options.');
  // Camera is flipped BEFORE pose inference upstream and only hands are
  // swapped by run_tracking.py; verify this pose index default on real hardware.
  const indices=MP_TO_COCO.map((_,i)=>MP_TO_COCO[image.swapPoseSides?SIDES[i]:i]);
  const keypoints=indices.map(i=>{
    const p=m.pose[i];
    return p?[p.x,p.y,finite(p.visibility)?clamp(p.visibility):0]:[0,0,0];
  });
  // Keep 3D coordinates in avatar-local camera basis (+X avatar left,
  // +Y up, +Z toward camera). Pose visibility comes from paired image points.
  const worldKeypoints=m.pose_world.length===33&&m.pose.length===33?
    indices.map((i,j)=>{
      const p=m.pose_world[i];
      return [p.x*(image.mirrored?-1:1),-p.y,-p.z,keypoints[j][2]];
    }):null;
  return {schemaVersion:1,timestamp:m.timestamp,source:'mediapipe',image,
    keypoints,worldKeypoints, hands:m.hands,handsWorld:m.hands_world??null,handScores:m.hand_scores??null,
    bodyDetected:m.pose.length===33};
}
// Persistent control state, separate from the event edge. Important:
// Member 5 repeats move/idle even while grabbing, and release must always win.
/** Maintains calibrated tracking state, monotonic message ordering, and control timeouts for an avatar runtime. */
export class Member5Session {
  /**
   * Creates a tracking session adapter attached to an `AvatarRuntime`.
   * @param runtime Avatar runtime receiving adapted landmark frames and live control updates.
   * @param opts Optional default camera configuration overrides.
   */
  constructor(runtime,opts={}){
    this.runtime=runtime;this.options={...DEFAULT_CAMERA,...opts,swapPoseSides:opts.swapPoseSides??(opts.mirrored??DEFAULT_CAMERA.mirrored)};
    this.calibrator=new CoordinateCalibrator(this.options);
    this.lastControl=null;this.lastControlAt=-Infinity;this.lastLandmarks=null;
    this.lastTimes={control:-Infinity,landmarks:-Infinity};
    this.stats={control:0,landmarks:0,dropped:0};
  }
  /**
   * Validates, orders, calibrates, and applies an incoming Member 5 WebSocket message.
   * @param message Raw parsed JSON message from the tracker.
   * @param now Monotonic timestamp in milliseconds (defaults to `performance.now()`).
   * @returns `true` if accepted and applied, or `false` if dropped as out-of-order.
   * @throws {Error} When `message` fails Member 5 schema validation.
   */
  accept(message,now=performance.now()){
    const m=validateMember5(message);
    if(m.timestamp<this.lastTimes[m.type]){this.stats.dropped++;return false;}
    this.lastTimes[m.type]=m.timestamp;this.stats[m.type]++;
    if(m.type==='landmarks'){
      if(m.image_size){this.calibrator.width=m.image_size.width;this.calibrator.height=m.image_size.height;}
      const c=this.calibrator.update(m);
      const safe=c.usable?m:{...m,pose:[],pose_world:[]};
      this.lastLandmarks=adaptLandmarks(safe,{...this.options,swapPoseSides:c.swap});
      this.runtime.setTracking(this.lastLandmarks);
    }else{
      this.lastControl=m;this.lastControlAt=now;
      this.applyControl(m);
    }
    return true;
  }
  /**
   * Reconfigures camera orientation options and resets calibration and tracked landmark state.
   * @param opts Camera configuration `{ width?, height?, mirrored?, swapPoseSides? }`.
   */
  configure(opts){
    this.options={...DEFAULT_CAMERA,...opts,swapPoseSides:opts.swapPoseSides??(opts.mirrored??DEFAULT_CAMERA.mirrored)};
    this.calibrator.configure(this.options);
    this.lastLandmarks=null;
    this.runtime.setTracking(null);
  }
  /**
   * Translates a validated `control` message into persistent holding, moving, and per-hand finger mode state.
   * @param m Validated Member 5 `control` message.
   */
  applyControl(m){
    const holding=m.action!=='release'&&m.grabbing&&['left','right'].includes(m.hand);
    // During body loss the upstream contract retains a hand grab temporarily.
    // Movement depends on tracking_ok and direction, not edge action alone.
    const moving=m.tracking_ok&&m.metrics?.body_calibrated!==false&&Math.hypot(m.direction.x,m.direction.y,m.direction.z)>.01;
    // V1.0 global edge stays unchanged; optional per-hand states drive visuals.
    const meta=m.metrics;
    const explicit=typeof meta?.left_grabbing==='boolean'&&typeof meta?.right_grabbing==='boolean';
    const heldSides=explicit?(holding?['left','right'].filter(s=>meta[s+'_grabbing']):[]):undefined;
    // Only known, active per-hand modes opt into measured live finger posing.
    // The global v1.0 grab/release and legacy authored clips remain unchanged.
    const fingerModes={};
    for(const side of heldSides??(holding?[m.hand]:[])){
      if(meta?.[side+'_pinch_active']===true)fingerModes[side]='pinch';
      else if(meta?.[side+'_fist_active']===true)fingerModes[side]='fist';
    }
    this.runtime.setLiveControl({holding,moving,hand:holding?m.hand:'right',fingerModes,
      ...(heldSides!==undefined?{heldSides:heldSides.length||!holding?heldSides:[m.hand]}:{})});
  }
  /**
   * Clears active hold and movement control state if no control message arrived within 1 second.
   * @param now Monotonic timestamp in milliseconds (defaults to `performance.now()`).
   */
  tick(now=performance.now()){
    if(this.lastControl && now-this.lastControlAt>1000){
      this.runtime.setLiveControl({holding:false,moving:false,hand:'right'});
      this.lastControl=null;
    }
  }
  /** Resets calibration, timestamps, cached messages, and runtime tracking/control state. */
  reset(){
    this.calibrator.configure(this.options);
    this.lastControl=null;this.lastControlAt=-Infinity;this.lastLandmarks=null;
    this.lastTimes={control:-Infinity,landmarks:-Infinity};
    this.runtime.setTracking(null);
    this.runtime.setLiveControl({holding:false,moving:false,hand:'right'});
  }
}
/**
 * Estimates normalized `[0, 1]` flexion ratios for a 4-point finger chain using relative image coordinates.
 * @param points Array of 21 hand landmark objects `{ x, y, z }`.
 * @param chain Four landmark indices ordered from knuckle to fingertip.
 * @param width Image width in pixels (defaults to `640`).
 * @param height Image height in pixels (defaults to `480`).
 * @returns Three normalized flexion ratios `[joint0, joint1, joint2]`, or `null` if landmarks are invalid/degenerate.
 */
export function fingerFlex(points,chain,width=640,height=480){
  if(!Array.isArray(points)||points.length!==21||!points.every(validPoint))return null;
  const [a,b,c,d]=chain.map(i=>points[i]);
  const v=(p,q)=>[(q.x-p.x)*width,(q.y-p.y)*height,(q.z-p.z)*width];
  const angle=(u,w)=>{
    const den=Math.hypot(...u)*Math.hypot(...w);
    return den>1e-5? Math.acos(clamp(u.reduce((s,x,i)=>s+x*w[i],0)/den,-1,1)):null;
  };
  const u=v(a,b),w=v(b,c),z=v(c,d);
  const joint0=angle(v(points[0],a),u),joint1=angle(u,w),joint2=angle(w,z);
  if(joint0===null||joint1===null||joint2===null)return null;
  // Map flexion to 0..1 blend toward authored closed hand.
  return [clamp(joint0/(Math.PI/2)),clamp(joint1/(Math.PI/2)),clamp(joint2/(Math.PI/2))];
}
