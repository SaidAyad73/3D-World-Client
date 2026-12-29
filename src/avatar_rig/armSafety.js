/**
 * Joint-cone limits and torso/head ellipsoid collision guard for retargeted arm segments.
 */
import * as THREE from 'three';
const V=(x=0,y=0,z=0)=>new THREE.Vector3(x,y,z);
const clamp=THREE.MathUtils.clamp;
/** Maximum allowed shoulder and elbow cone angles in degrees. */
export const LIMITS=Object.freeze({shoulder:150,elbow:150});
const rad=THREE.MathUtils.degToRad;
/** Project a unit direction onto a circular cone; preserves the nearest
 * direction on the cone, including a stable antiparallel fallback. */
export function limitCone(direction,axis,degrees,preferred=V(0,0,1)){
  const d=direction.clone().normalize(),a=axis.clone().normalize(),cos=Math.cos(rad(degrees));
  const dot=clamp(d.dot(a),-1,1);
  if(dot>=cos-1e-9)return d;
  const tangent=d.clone().addScaledVector(a,-dot);
  if(tangent.lengthSq()<1e-10)tangent.copy(preferred).addScaledVector(a,-preferred.dot(a));
  if(tangent.lengthSq()<1e-10)tangent.set(0,1,0).addScaledVector(a,-a.y);
  if(tangent.lengthSq()<1e-10)tangent.set(1,0,0).addScaledVector(a,-a.x);
  return a.multiplyScalar(cos).addScaledVector(tangent.normalize(),Math.sin(rad(degrees))).normalize();
}
/** Tests whether segment `[a, b]` (starting at fraction `skip`) intersects an ellipsoid inflated by `radius`. */
export function segmentHitsEllipsoid(a,b,box,radius=0,skip=0){
  const q=p=>{const d=p.clone().sub(box.center);return V(d.dot(box.x)/(box.rx+radius),d.dot(box.y)/(box.ry+radius),d.dot(box.z)/(box.rz+radius));};
  const u=q(a.clone().lerp(b,skip)),v=q(b),d=v.sub(u);
  const t=d.lengthSq()>1e-12?clamp(-u.dot(d)/d.lengthSq(),0,1):0;
  return u.addScaledVector(d,t).lengthSq()<1-1e-7;
}
/** Tracks torso/head proxy ellipsoids and enforces angular limits and non-penetration on arm bones. */
export class ArmSafety{
  constructor(root,bones){
    this.root=root;this.bones=bones;this.torso=null;
    this.stats={joint:0,collision:0,blocked:0,unresolved:0};
  }
  point(b){return this.root.worldToLocal(b.getWorldPosition(V()));}
  begin(reset=true){
    if(reset)this.stats={joint:0,collision:0,blocked:0,unresolved:0};
    const l=this.point(this.bones.get('LeftUpperArm')),r=this.point(this.bones.get('RightUpperArm'));
    const h=this.point(this.bones.get('Hips')),mid=l.clone().add(r).multiplyScalar(.5);
    const x=l.clone().sub(r).normalize(),up=mid.clone().sub(h);
    const height=Math.max(.15,up.length()),width=Math.max(.15,l.distanceTo(r));
    const y=up.addScaledVector(x,-up.dot(x)).normalize(),z=x.clone().cross(y).normalize();
    const make=(t,rx,ry,rz)=>({center:h.clone().addScaledVector(y,t*height).addScaledVector(z,.035*width),x,y,z,rx:rx*width,ry:ry*height,rz:rz*width});
    // Proportions measured against James's actual torso, scaled by the rig.
    // Deliberately excludes shoulder attachment and models soft clothes loosely.
    const head=this.bones.get("Head");
    this.torso={x,y,z,width,height,volumes:[
      make(.67,.43,.47,.30), // chest
      make(.22,.37,.42,.29), // abdomen
      make(-.07,.40,.23,.28) // pelvis
    ]};
    if(head)this.torso.volumes.push({
      center:this.point(head).addScaledVector(y,height*.165).addScaledVector(z,width*.11),
      x,y,z,rx:.25*width,ry:.28*height,rz:.33*width
    });
    return this.torso;
  }
  radii(index){return this.torso.width*(index===0?.105:.085);}
  hits(start,end,index){
    const radius=this.radii(index);
    const hits=(a,b,r,skip)=>this.torso.volumes.some(v=>segmentHitsEllipsoid(a,b,v,r,skip));
    // Shoulder starts inside its own attachment; skip only proximal 18%.
    if(hits(start,end,radius,index===0?.18:0))return true;
    if(index===1){
      // Conservative palm/fingers capsule beyond wrist. This is a proxy,
      // not a finger-by-finger triangle mesh collision solver.
      const handEnd=end.clone().addScaledVector(end.clone().sub(start).normalize(),this.torso.width*.33);
      if(hits(end,handEnd,this.torso.width*.09,0))return true;
    }
    return false;
  }
  choose({side,index,start,length,desired,upper,fallback}){
    const T=this.torso,out=T.x.clone().multiplyScalar(side==='Left'?1:-1);
    const axis=index===0?out:upper;
    const limit=index===0?LIMITS.shoulder:LIMITS.elbow;
    const limited=d=>limitCone(d,axis,limit,T.z);
    const target=limited(desired);
    const joint=target.angleTo(desired)>1e-5;
    if(joint)this.stats.joint++;
    const safe=d=>!this.hits(start,start.clone().addScaledVector(d,length),index);
    if(safe(target))return {direction:target,changed:joint,safe:true};
    this.stats.collision++;
    // Search toward a few safe physical directions, choose smallest angular
    // deviation. Forward candidates let real crossed arms remain in FRONT.
    const candidates=[
      T.z.clone(),out.clone(),out.clone().add(T.z).normalize(),
      out.clone().addScaledVector(T.y,-1).normalize(),
      out.clone().add(T.y).normalize(),
      T.z.clone().addScaledVector(T.y,-.6).normalize(),
      T.z.clone().addScaledVector(T.y,.65).normalize(),
      T.y.clone().negate(),T.y.clone(),fallback
    ].filter(Boolean);
    let best=null,score=Infinity;
    for(const c of candidates){
      // Sweep great-circle directions via unit quaternion; even an exactly
      // opposite target has a stable intermediate direction.
      const q=new THREE.Quaternion().setFromUnitVectors(target,c.clone().normalize());
      for(let j=1;j<=12;j++){
        const d=limited(target.clone().applyQuaternion(new THREE.Quaternion().slerp(q,j/12)));
        if(!safe(d))continue;
        const a=d.angleTo(desired);
        if(a<score){score=a;best=d;}
        break;
      }
    }
    if(best)return {direction:best,changed:true,safe:true};
    this.stats.blocked++;
    return {direction:target,changed:joint,safe:false};
  }
  inspect(){
    this.begin(false);const collisions=[];
    for(const side of ['Left','Right']){
      const s=this.point(this.bones.get(side+'UpperArm')),e=this.point(this.bones.get(side+'ForeArm')),w=this.point(this.bones.get(side+'Hand'));
      if(this.hits(s,e,0))collisions.push(side+' upper');
      if(this.hits(e,w,1))collisions.push(side+' forearm/hand');
    }
    return collisions;
  }
}
