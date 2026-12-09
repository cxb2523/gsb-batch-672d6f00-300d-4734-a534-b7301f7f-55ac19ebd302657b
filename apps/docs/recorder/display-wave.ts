export const barCount = 90;
export const waveStart = .302;
export const waveWidth = .623;
export const orange = "#e47742";
export const waveLanes = Math.ceil(barCount / 4);
const rgb = orange.slice(1).match(/../g)!.map(hex => (parseInt(hex, 16) / 255).toFixed(6));

export function samplePeaks(samples: Float32Array) {
  const peaks = new Float32Array(barCount);
  for (let j = 0; j < samples.length; j++) {
    const i = Math.floor(j * barCount / samples.length);
    peaks[i] = Math.max(peaks[i], Math.abs(samples[j]));
  }
  const max = Math.max(.0001, ...peaks);
  return peaks.map(v => v / max);
}

export const displayWaveWGSL = /* wgsl */ `
const recorderOrange=vec3f(${rgb.join(",")});
const barCount=${barCount};
const waveLeft=404.0*(${waveStart}-.5);
const waveSpan=404.0*${waveWidth};
const barPitch=waveSpan/f32(barCount);
const reachBars=4.25;
const maxDepth=4.0;
fn magnification(depth:f32)->f32{return 1.0+.46*depth/maxDepth;}
fn localLift(x:f32,focus:f32)->f32 {
 return 1.0-smoothstep(0.0,reachBars,abs(x-focus)*f32(barCount));
}
fn waveBar(i:i32)->vec4f {
 let x=(f32(i)+.5)/f32(barCount);
 let depth=maxDepth*mix(localLift(x,f.geo.x),localLift(x,f.geo.w),f.extra.x);
 let peak=r.peaks[i / 4][i % 4];
 return vec4f(waveLeft+x*waveSpan,-1.35*depth/maxDepth,
              (.95+21.0*peak)*magnification(depth),depth);
}
fn waveDistance(p:vec2f,bar:vec4f)->f32{
 if(bar.z<0.0){return 10000.0;}
 let q=p-bar.xy;
 let radius=.85*magnification(bar.w);
 return length(vec2f(q.x,q.y-clamp(q.y,-bar.z+radius,bar.z-radius)))-radius;
}
// A bent strip: a flat crown, quarter-round returns and feet at the two ends.
const needleUnder=maxDepth+1.2;
const needleTop=needleUnder+1.5;
fn needleEnd()->f32{return r.form.z*.5-displayInset();}
const needleBend=3.2;
const needleHalfWidth=.675;
fn needleLocal(p:vec2f)->vec2f{return p-vec2f(waveLeft+r.textureMode.y*waveSpan,0);}
fn needleSlice(p:vec2f,z:f32)->f32{
 let outer=needleEnd()-needleBend+sqrt(max(0.0,needleBend*needleBend-pow(max(0.0,z-(needleTop-needleBend)),2.0)));
 let lip=.16;
 let dz=clamp(z-(needleTop-lip),0.0,lip);
 let w=needleHalfWidth-lip+sqrt(max(0.0,lip*lip-dz*dz));
 let outside=box(p,vec2f(w,outer),.32);
 if(z>=needleUnder){return outside;}
 let innerR=needleBend-(needleTop-needleUnder);
 let y=needleEnd()-needleBend+sqrt(max(0.0,innerR*innerR-pow(max(0.0,z-(needleTop-needleBend)),2.0)));
 return max(outside,y-abs(p.y));
}
fn needleShadow(pos:vec2f,ray:vec2f,level:f32)->f32{
 let p=needleLocal(pos);
 if(abs(p.x)>needleHalfWidth+(abs(ray.x)+.25)*needleTop+1.0){return 0.0;}
 var shade=0.0;
 for(var j=0;j<=8;j++){
  let z=needleTop*f32(j)/8.0;let dz=z-level;
  if(dz<=0.0){continue;}
  shade=max(shade,occult(needleSlice(p+ray*dz,z),.35+.18*dz));
 }
 return shade;
}
fn needleSurface(pos:vec2f,eye:vec2f,L:vec3f,H:vec3f,aa:f32)->vec4f{
 let p=needleLocal(pos);
 if(abs(p.x)>needleHalfWidth+abs(eye.x)*needleTop+aa){return vec4f(0);}
 var coverage=0.0;var color=vec3f(0);
 for(var j=0;j<=16;j++){
  let u=f32(j)/16.0;let z=needleTop*(1.0-pow(1.0-u,2.0));
  let q=p+eye*z;let sd=needleSlice(q,z);
  let mask=clamp(.5-sd/aa,0.0,1.0);
  let side=clamp((abs(q.x)-(needleHalfWidth-.19))/.19,0.0,1.0);
  let bend=clamp((abs(q.y)-(needleEnd()-needleBend))/needleBend,0.0,1.0);
  let xy=vec2f(sign(q.x)*side,sign(q.y)*bend);
  let normal=normalize(vec3f(xy,sqrt(max(.004,1.0-dot(xy,xy)))));
  let finish=recorderOrange*(.66+.38*max(0.0,dot(normal,L)))+vec3f(.28)*pow(max(0.0,dot(normal,H)),54.0);
  // Keep the nearest covered layer without accumulating opacity at the silhouette.
  color=mix(color,finish,mask/max(mask,coverage+.00001));
  coverage=max(coverage,mask);
 }
 return vec4f(color,coverage);
}
fn waveReadout(p:vec2f,base:vec3f,ray:vec2f,aa:f32)->vec3f {
 let index=i32(floor((p.x-waveLeft)/barPitch));
 let i=clamp(index,0,barCount-1);
 let bar=waveBar(i);
 let face=clamp(.5-waveDistance(p,bar)/aa,0.0,1.0);


 var floorShadow=0.0;var faceShadow=0.0;
 for(var side=0;side<select(1,2,f.extra.x>0.0);side++){
 let focusIndex=select(f.geo.x,f.geo.w,side==1)*f32(barCount)-.5;
 for(var j=max(0,i32(ceil(focusIndex-reachBars)));j<=min(barCount-1,i32(floor(focusIndex+reachBars)));j++){
   let other=waveBar(j);
   let z=other.w;
   floorShadow=max(floorShadow,occult(waveDistance(p+ray*z,other),.45+.066*z)*smoothstep(0.0,2.0,z));
   let dz=z-bar.w;
   if(dz>0.0 && j!=i){
    faceShadow=max(faceShadow,occult(waveDistance(p+ray*dz,other),.4+.066*dz)*smoothstep(0.0,1.0,dz));
   }
 }
 }
 floorShadow=max(floorShadow,needleShadow(p,ray,0.0)*.8);
 faceShadow=max(faceShadow,needleShadow(p,ray,bar.w)*.8);
 return mix(base*(1.0-.82*floorShadow),vec3f(.76,.82,.82)*(1.0-.65*faceShadow),face);
}
`;
