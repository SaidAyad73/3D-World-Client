import type {Scene} from './types'
export function studio(){
 const scene:Scene={version:1,units:'relative',spawn:[0,0,2],objects:[]}
 function box(id:string,x:number,y:number,z:number,w:number,h:number,d:number,color:string,movable=false){
 scene.objects.push({id,label:id,color,position:[x,y,z],size:[w,h,d],rotation:[0,0,0,1],physics:{body_type:movable?'dynamic':'fixed',mass_kg:movable?1:0,friction:.65,restitution:.17}})
 }
 box('shell-floor',0,-.1,0,10,.2,10,'#ba9c7f')
 for(const sign of [-1,1]){
 box('shell-wall-'+(sign+1),0,1.65,sign*5,10,3.3,.15,'#d6d3bc')
 box('shell-wall-'+(sign+2),sign*5,1.65,0,.15,3.3,10,'#abc1b6')
 }
 box('rug',0,.012,0,5,.024,4,'#ded1b7')
 box('sofa',0,.32,-2.4,3.6,.64,1.3,'#375e54')
 box('back',0,.85,-2.91,3.6,.8,.3,'#365c4f')
 for(const side of [-1,1]){
 box('arm'+side,side*1.65,.8,-2.4,.3,.52,1.3,'#375e54')
 box('cushion'+side,side,.82,-2.3,.78,.36,.72,'#c58a46',true)
 }
 box('table',0,.38,0,2,.7,1,'#6d4333')
 box('parcel',0,.99,.24,.5,.5,.5,'#ec7340',true)
 box('book',-.65,.8,0,.46,.12,.58,'#486175',true)
 for(let i=0;i<3;i++)box('print'+i,(i-1)*1.32,2.1,-4.88,1.12,1.54,.065,['#cb643e','#e4ae57','#446870'][i])
 return {scene,files:{}}
}
