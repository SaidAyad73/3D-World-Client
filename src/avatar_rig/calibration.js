/** Camera orientation and anatomical indexing are separate concepts. For the
 * supplied front-facing tracker, infer the raw index convention from stable
 * shoulder/hip ordering, without touching the already-corrected hand labels.
 * Hold ambiguous or changing mappings rather than feed an inverted arm pose.
 */
const visible=p=>p&&Number.isFinite(p.visibility)&&p.visibility>=.65;
/**
 * Infers whether raw MediaPipe left/right pose indices should be swapped from frontal shoulder/hip geometry.
 * @param message Incoming Member 5 `landmarks` message containing `pose` and optional `pose_world`.
 * @param mirrored Whether the upstream camera feed is horizontally mirrored.
 * @param width Frame width in pixels (defaults to `640`).
 * @param height Frame height in pixels (defaults to `480`).
 * @returns `true` to swap raw sides, `false` to retain them, or `null` when geometry is ambiguous or occluded.
 */
export function inferPoseSwap(message,mirrored,width=640,height=480){
  const p=message.pose;
  if(p?.length!==33||![11,12,0].every(i=>visible(p[i])))return null;
  // Enough lateral separation, consistent shoulders and hips, near level.
  const dx=p[11].x-p[12].x,hip=p[23].x-p[24].x;
  if(Math.abs(dx)<.09||(visible(p[23])&&visible(p[24])&&Math.abs(hip)>.045&&Math.sign(dx)!==Math.sign(hip))||
    Math.abs(p[11].y-p[12].y)*height>Math.abs(dx)*width*.65)return null;
  if(message.pose_world?.length===33){
    const w=message.pose_world;
    const x=w[11].x-w[12].x,z=w[11].z-w[12].z;
    if(Math.abs(x)<.08||Math.abs(z)>Math.abs(x)*.8||Math.sign(x)!==Math.sign(dx))return null;
    // Nose should be toward camera, not behind the shoulder midpoint.
    if(w[0].z>(w[11].z+w[12].z)/2+.035)return null;
  }
  return dx*(mirrored?-1:1)<0;
}
/** Stateful vote-based calibrator that locks pose side mapping once a frontal pose is confirmed. */
export class CoordinateCalibrator{
  /**
   * Creates a calibrator initialized with optional camera orientation settings.
   * @param options Camera configuration `{ mirrored?, swapPoseSides?, width?, height? }`.
   */
  constructor(options={}){this.configure(options);}
  /**
   * Resets calibration votes and confirmation state using the provided camera options.
   * @param options Camera configuration `{ mirrored?, swapPoseSides?, width?, height? }`.
   */
  configure(options={}){
    this.mirrored=options.mirrored??true;
    this.swap=options.swapPoseSides??this.mirrored;
    this.width=options.width??640;this.height=options.height??480;
    this.pending=null;this.votes=0;this.confirmed=false;this.mismatch=false;
    this.status='Waiting for frontal pose';
  }
  /**
   * Processes one landmarks message and returns whether its pose side mapping is safe to use.
   * @param message Incoming Member 5 `landmarks` message.
   * @returns Object `{ swap, usable }` indicating whether to swap indices and whether pose data should be applied.
   */
  update(message){
    if(message.pose.length!==33){this.pending=null;this.votes=0;this.status='Body lost';return {swap:this.swap,usable:false};}
    const evidence=inferPoseSwap(message,this.mirrored,this.width,this.height);
    if(evidence===null){
      this.pending=null;this.votes=0;
      this.status=this.mismatch?'Side mismatch · recalibrate':this.confirmed?'Calibrated · retained':'Face camera to calibrate';
      // Don't invent identity during initial ambiguity. Once confirmed,
      // retain identity during partial occlusion.
      return {swap:this.swap,usable:this.confirmed&&!this.mismatch};
    }
    if(evidence===this.swap){
      this.confirmed=true;this.mismatch=false;this.pending=null;this.votes=0;
      this.status='Calibrated · '+(this.swap?'raw sides swapped':'raw sides retained');
      return {swap:this.swap,usable:true};
    }
    // Once calibrated, changing body orientation must NOT relabel a person's
    // arms automatically. Hold unsafe/contradictory frames until recalibration.
    if(this.confirmed){this.mismatch=true;this.status='Side mismatch · recalibrate';return {swap:this.swap,usable:false};}
    if(this.pending!==evidence){this.pending=evidence;this.votes=0;}
    this.votes++;
    if(this.votes>=3){
      this.swap=evidence;this.confirmed=true;this.mismatch=false;this.pending=null;this.votes=0;
      this.status='Calibrated · '+(this.swap?'raw sides swapped':'raw sides retained');
      return {swap:this.swap,usable:true};
    }
    this.status='Calibrating '+this.votes+'/3';
    return {swap:this.swap,usable:false};
  }
}
