/**
 * Canonical 17-point COCO frame validation, segment direction math, and synthetic test pose generator.
 */
// Canonical 17-point representation for Atlas demo and Member 5 adapter.
/** Landmark index constants for the 17-point COCO skeleton layout. */
export const COCO = Object.freeze({
  nose:0,leftEye:1,rightEye:2,leftEar:3,rightEar:4,
  leftShoulder:5,rightShoulder:6,leftElbow:7,rightElbow:8,
  leftWrist:9,rightWrist:10,leftHip:11,rightHip:12,
  leftKnee:13,rightKnee:14,leftAnkle:15,rightAnkle:16
});
/** Arm bone name triples paired with their corresponding COCO keypoint indices. */
export const ARM_CHAINS = [
  {side:'Left', bones:['LeftUpperArm','LeftForeArm','LeftHand'], indices:[5,7,9]},
  {side:'Right',bones:['RightUpperArm','RightForeArm','RightHand'],indices:[6,8,10]}
];
/** Validates a v1 tracking frame and throws if required metadata or keypoint bounds are invalid. */
export function validateFrame(f) {
  if (!f || f.schemaVersion !== 1 || !Number.isFinite(f.timestamp) ||
      !Number.isFinite(f.image?.width) || f.image.width <= 0 ||
      !Number.isFinite(f.image?.height) || f.image.height <= 0 ||
      typeof f.image?.mirrored !== 'boolean' || !Array.isArray(f.keypoints) ||
      f.keypoints.length !== 17) throw Error('Expected v1 frame: timestamp, image {width,height,mirrored}, 17 keypoints.');
  f.keypoints.forEach((p,i)=>{
    if (!Array.isArray(p) || p.length !== 3 || !p.every(Number.isFinite) ||
       (f.source!=='mediapipe'&&(p[0]<0 || p[0]>1 || p[1]<0 || p[1]>1)) || p[2]<0 || p[2]>1)
       throw Error(`Keypoint ${i} must be [normalized x, normalized y, confidence], each in [0,1].`);
  });
  if(f.worldKeypoints!=null && (!Array.isArray(f.worldKeypoints)||f.worldKeypoints.length!==17||
      f.worldKeypoints.some(p=>!Array.isArray(p)||p.length!==4||!p.every(Number.isFinite)||p[3]<0||p[3]>1)))
    throw Error('Malformed world keypoints.');
  return f;
}
/**
 * Computes a unit direction vector from keypoint `a` to `b`, preferring 3D world keypoints
 * and falling back to aspect-corrected image-plane coordinates.
 */
export function segmentDirection(frame, a, b, minConfidence=.5) {
  const A=frame.keypoints[a], B=frame.keypoints[b];
  if (Math.min(A[2],B[2])<minConfidence) return null;
  if(frame.worldKeypoints){
    const a3=frame.worldKeypoints[a],b3=frame.worldKeypoints[b];
    if(Math.min(a3[3],b3[3])>=minConfidence){
      const d=[b3[0]-a3[0],b3[1]-a3[1],b3[2]-a3[2]];
      const length=Math.hypot(...d);
      if(length>1e-5)return d.map(x=>x/length);
    }
    // If a world segment is degenerate, fall back to image direction.
  }
  const dx=(B[0]-A[0])*frame.image.width*(frame.image.mirrored?-1:1);
  const dy=(A[1]-B[1])*frame.image.height;
  const length=Math.hypot(dx,dy);
  return length>1e-5 ? [dx/length,dy/length,0] : null;
}
/** Generates a synthetic v1 tracking frame for offline testing and safety guard demonstrations. */
export function demoFrame(name='neutral', t=0){
  // Synthetic, physically plausible screen-plane points; not YOLO inference.
  const k=[
    [.50,.17,.99],[.52,.155,.99],[.48,.155,.99],[.55,.17,.98],[.45,.17,.98],
    [.60,.31,.99],[.40,.31,.99],[.64,.46,.99],[.36,.46,.99],[.65,.61,.99],[.35,.61,.99],
    [.555,.60,.99],[.445,.60,.99],[.56,.77,.99],[.44,.77,.99],[.565,.94,.99],[.435,.94,.99]
  ];
  if(name==='raise-left'){k[7]=[.74,.27,.99]; k[9]=[.76,.115,.99];}
  if(name==='raise-right'){k[8]=[.26,.27,.99]; k[10]=[.24,.115,.99];}
  if(name==='both'){k[7]=[.75,.31,.99]; k[9]=[.81,.19,.99];k[8]=[.25,.31,.99]; k[10]=[.19,.19,.99];}
  if(name==='wave'){
    k[7]=[.735,.32,.99];k[9]=[.735+.055*Math.sin(t*4),.17,.99];
  }
  // Deliberately impossible synthetic targets for demonstrating the guard.
  // They are never sent to Member 5 and do not affect normal live tracking.
  if(name==='collision-test'){k[7]=[.42,.46,.99];k[9]=[.31,.53,.99];k[8]=[.58,.46,.99];k[10]=[.69,.53,.99];}
  if(name==='joint-test'){k[7]=[.78,.31,.99];k[9]=[.61,.31,.99];k[8]=[.22,.31,.99];k[10]=[.39,.31,.99];}
  if(name==='occluded'){k[7][2]=.12;k[9][2]=.1;}
  return {schemaVersion:1,timestamp:Date.now(),image:{width:640,height:480,mirrored:false},keypoints:k};
}
