/**
 * Skeleton bone-name normalization and canonical alias resolution for Atlas and Mixamo-compatible humanoid rigs.
 */
// Mixamo prefixes may be sanitized by glTF or Three.js. Keep the actual names
// for AnimationMixer tracks and expose canonical member-1 aliases separately.
const normalize = s => s.toLowerCase().replace(/[^a-z0-9]/g,'').replace(/^mixamorig\d*/, '');
/** Canonical bone name mapped to accepted raw rig bone aliases. */
export const aliases = {
  Root:['Root'], Hips:['Hips'], Spine:['Spine'], Chest:['Chest','Spine2','Spine1'],
  Neck:['Neck'],Head:['Head']
};
for(const s of ['Left','Right']){
  for(const [canonical, alternatives] of Object.entries({
    Shoulder:['Shoulder'], UpperArm:['UpperArm','Arm'], ForeArm:['ForeArm'], Hand:['Hand'],
    UpperLeg:['UpperLeg','UpLeg'],LowerLeg:['LowerLeg','Leg'],Foot:['Foot'],
    Thumb:['Thumb','HandThumb1'],ThumbTip:['ThumbTip','HandThumb2'],Thumb3:['Thumb3','HandThumb3'],
    Index:['Index','HandIndex1'],IndexTip:['IndexTip','HandIndex2'],Index3:['Index3','HandIndex3'],
    Middle:['Middle','HandMiddle1'],MiddleTip:['MiddleTip','HandMiddle2'],Middle3:['Middle3','HandMiddle3'],
    Ring:['Ring','HandRing1'],RingTip:['RingTip','HandRing2'],Ring3:['Ring3','HandRing3'],
    Pinky:['Pinky','HandPinky1'],PinkyTip:['PinkyTip','HandPinky2'],Pinky3:['Pinky3','HandPinky3']
  })) aliases[s+canonical]=alternatives.map(a=>s+a);
}
/**
 * Maps raw rig bones to canonical names, validates required humanoid limbs, and identifies the rig kind.
 * @param rawBones Map of raw GLTF bone names to `THREE.Bone` instances.
 * @returns Object `{ bones, kind }` containing the aliased bone map and detected rig label.
 * @throws {Error} When any required left/right arm or leg bone is missing after alias resolution.
 */
export function resolveRig(rawBones){
  const indexed=new Map([...rawBones].map(([n,b])=>[normalize(n),b]));
  const bones=new Map(rawBones);
  for(const [n,names] of Object.entries(aliases)){
    for(const alias of names){
      const bone=indexed.get(normalize(alias));
      if(bone){bones.set(n,bone);break;}
    }
  }
  for(const side of ['Left','Right'])
    for(const suffix of ['UpperArm','ForeArm','Hand','UpperLeg','LowerLeg','Foot'])
      if(!bones.has(side+suffix))throw Error('Rig does not contain '+side+suffix+' (Atlas or standard Mixamo skeleton required).');
  return {bones,kind:[...rawBones.keys()].some(n=>/mixamorig/i.test(n))?'Mixamo-compatible':'Atlas / canonical humanoid'};
}
/** Landmark index chains (base to tip) for each of the five fingers. */
export const FINGER_CHAINS=[
  {name:'Thumb',points:[1,2,3,4]},
  {name:'Index',points:[5,6,7,8]},
  {name:'Middle',points:[9,10,11,12]},
  {name:'Ring',points:[13,14,15,16]},
  {name:'Pinky',points:[17,18,19,20]}
];
