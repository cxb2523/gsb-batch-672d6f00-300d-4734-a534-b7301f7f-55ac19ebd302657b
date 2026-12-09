import type { Parameters as SurfaceParameters, SurfaceBinding, SurfaceBindingContext } from "@oyn/core";
import {
  displayWaveWGSL,
  waveLanes,
  waveStart,
  waveWidth,
} from "./display-wave";
import { ceramicBevelWGSL } from "../../../packages/materials/src/ceramic/effects/ceramic-geometry";
import { gaussianCoverageWGSL } from "../../../packages/materials/dist/ceramic/effects/shadow.js";
import { createCeramicMaterial } from "@oyn/materials";
import { glazeWGSL } from "../../../packages/materials/src/ceramic/effects/glaze";
import engraved from "./engraving.json";
import { caps as layout, drive, chassis } from "./recorder-parts";

function ceramicOptics(pigment?: number[]) {
  const values = createCeramicMaterial().parameters.snapshot();
  if (pigment) values.set(pigment, 4);
  const vectors = Array.from(
    { length: values.length / 4 },
    (_, index) => `vec4f(${values.slice(index * 4, index * 4 + 4).join(",")})`,
  );
  return `CeramicOptics(${vectors.join(",")})`;
}
const stampBytes = Uint8Array.from(atob(engraved.trim()), (c) =>
  c.charCodeAt(0),
);

// Radial distance and height: almost vertical below the crown; only the foot flares.
const gripSection = [
  [0.698, 1],
  [0.723, 0.989],
  [0.737, 0.977],
  [0.75, 0.944],
  [0.753, 0.88],
  [0.773, 0.22],
  [0.778, 0.18],
  [0.789, 0.14],
  [0.811, 0.109],
  [0.852, 0.082],
  [0.922, 0.056],
  [1.02, 0.034],
  [1.16, 0.016],
  [1.33, 0.005],
  [1.5, 0.0008],
  [1.65, 0],
];
const gripKnots = gripSection.map(([r, z], i, pts) => {
  const secant = (j: number) =>
    (pts[j + 1][1] - pts[j][1]) / (pts[j + 1][0] - pts[j][0]);
  const tangent =
    i && i < pts.length - 1 ? 2 / (1 / secant(i - 1) + 1 / secant(i)) : 0;
  return `vec3f(${r.toFixed(7)},${z.toFixed(7)},${tangent.toFixed(7)})`;
});

const lampHeight = 455;
const mountScale = 0.4;
const softboxRadius = 100;
const gaussianExtent = 4;
const deckZ = 39;
const keyTopZ = deckZ + layout[0].shape.size[2];
const groundSpread = 2.8;
const restingLight = [-230, -350] as const;
const bodySize = [912.4, 408];
const bodyCentreX = 44;

export const recorderStudio = {
  waveLanes,
  lampHeight,
  mountScale,
  discPadding(width: number, height: number, pitch: number) {
    const extent =
      (drive.size[0] - 386.8) / 2 + Math.tan(pitch) * mountScale * 19;
    return {
      x: Math.ceil((extent * width) / 386.8) + 2,
      y: Math.ceil((extent * height) / 386.8) + 2,
    };
  },
  groundPadding(width: number, height: number, pitch: number) {
    // Bound the bitmap, not the light. Allow the housing to be partially offscreen.
    const heightZ = deckZ * mountScale;
    const t = heightZ / (lampHeight - heightZ);
    const span = pitch
      ? Math.hypot(innerWidth, innerHeight) / Math.cos(pitch)
      : 0;
    const margin = (px: number, size: number, viewport: number, rest: number) =>
      Math.ceil(
        t *
          ((gaussianExtent * softboxRadius * groundSpread * px) / size +
            Math.max(viewport + px, px * (0.5 + Math.abs(rest) / size))),
      ) + 2;
    return {
      x: margin(
        width,
        bodySize[0],
        span || innerWidth,
        restingLight[0] - bodyCentreX,
      ),
      y: margin(height, bodySize[1], span || innerHeight, restingLight[1]),
    };
  },
  stampBytes,
  engraving: /* wgsl */ `
${glazeWGSL}
const hardwareCeramic=${ceramicOptics()};
const displayCeramic=${ceramicOptics([23 / 255, 25 / 255, 26 / 255, 1])};
${ceramicBevelWGSL}
// At depth z, return the inset and the normal slope of the same machined section.
fn pocketSection(z:f32,drop:f32,lip:f32,foot:f32)->vec2f{
 if(z<lip){
   let y=lip-z;
   let x=sqrt(max(0.0,z*(2.0*lip-z)));
   return vec2f(x,x/max(.001,y));
 }
 let y=max(0.0,z-(drop-foot));
 let x=sqrt(max(0.0,(foot-y)*(foot+y)));
 return vec2f(lip+foot-x,x/max(.001,y));
}
fn pocketShadow(q:vec2f,h:vec2f,rise:f32,drop:f32,lip:f32,foot:f32,toLamp:vec2f)->f32{
 let above=${lampHeight.toFixed(1)}-mountScale*${deckZ.toFixed(1)}+rise;
 let ray=(toLamp)/above;
 let spread=${softboxRadius.toFixed(1)}/above;
 var blocked=0.0;
 if(rise>.001 && -box(q,h,14.0)<lip+foot+rise*(length(ray)+spread)){
   // At each height, the aluminum outside the opening can hide the softbox.
   for(var i=1;i<=10;i++){
     let t=f32(i)*.1;
     let dz=rise*t;
     let wall=box(q+ray*dz,h,14.0)+pocketSection(rise*(1.0-t),drop,lip,foot).x;
     let blur=max(.001,dz*spread);
     blocked=max(blocked,smoothstep(-blur,blur,wall));
   }
 }
 return blocked;
}
fn pocketLip(drop:f32)->f32{return min(.5,drop*.16);}
fn pocketFoot(drop:f32)->f32{return drop*.58;}
const displayDepth=10.0;
const displayDrop=mountScale*displayDepth;
const displayRoll=4.0;
const displayEdgeDrop=1.2;
fn displayInset()->f32{return pocketLip(displayDrop)+pocketFoot(displayDrop);}
fn displaySurfaceDepth(t:f32)->f32{return displayDrop-displayEdgeDrop*sqrt(max(0.0,1.0-t*t));}
fn displayPoint(pos:vec2f,h:vec2f,radius:f32,eye:vec2f)->vec2f{
 var q=pos;
 for(var i=0;i<3;i++){
   let t=clamp(1.0+(box(q,h,radius)+displayInset())/displayRoll,0.0,1.0);
   q=pos-eye*displaySurfaceDepth(t);
 }
 return q;
}
fn pocketSample(p:vec2f,h:vec2f,eye:vec2f,depth:f32,toLamp:vec2f)->vec4f{
 let sd=box(p,h,14.0);
 if(sd>=0.0){return vec4f(0);}
 let drop=mountScale*depth;
 let lip=pocketLip(drop);
 let foot=pocketFoot(drop);
 let width=lip+foot;
 var rise=drop;
 var normal=vec2f(0);
 if(-sd<width+length(eye)*drop){
   var lo=0.0;var hi=drop;
   for(var i=0;i<12;i++){
     let z=(lo+hi)*.5;
     if(box(p-eye*z,h,14.0)+pocketSection(z,drop,lip,foot).x<0.0){lo=z;}else{hi=z;}
   }
   if(hi<drop){
     rise=(lo+hi)*.5;
     normal=-edgeDir(p-eye*rise,h,14.0)*pocketSection(rise,drop,lip,foot).y;
   }
 }
 let q=p-eye*rise;
 return vec4f(normal,rise/mountScale,pocketShadow(q,h,rise,drop,lip,foot,toLamp+p-q));
}
// Resolve the narrow wall against a device pixel. A vertical wall has a bounded
// unit normal but an unbounded slope, so filter normals before converting back.
fn panelPocket(p:vec2f,h:vec2f,eye:vec2f,depth:f32,toLamp:vec2f)->vec4f{
 let pixel=r.form.yz/(f.rect.zw*f.geo.yz);
 let margin=.5*length(pixel);
 let sd=box(p,h,14.0);
 let drop=mountScale*depth;
 if(sd>margin || -sd>pocketLip(drop)+pocketFoot(drop)+length(eye)*drop+margin){
   return pocketSample(p,h,eye,depth,toLamp);
 }
 var n=vec3f(0);
 var values=vec2f(0);
 for(var i=0u;i<8u;i++){
   let offset=((vec2f(f32(i),f32((i*3u)%8u))+.5)/8.0-.5)*pixel;
   let sample=pocketSample(p+offset,h,eye,depth,toLamp-offset);
   n+=normalize(vec3f(sample.xy,1.0));
   values+=sample.zw;
 }
 return vec4f(n.xy/max(.00001,n.z),values*.125);
}
fn gripOffset(p:vec2f,r:f32)->vec2f{
 let vertical=abs(p.y)>abs(p.x);
 let local=select(p,p.yx,vertical);
 let axis=clamp(abs(local.x),r*.22,r*.80)*select(-1.0,1.0,local.x>=0.0);
 let delta=local-vec2f(axis,0.0);
 return select(delta,delta.yx,vertical);
}
// Height and radial derivative share the same smooth section.
fn gripProfile(t:f32)->vec2f{
 let knots=array<vec3f,${gripKnots.length}>(${gripKnots.join(",")});
 if(t<=knots[0].x){return vec2f(1,0);}
 for(var i=1u;i<${gripKnots.length}u;i++){
  let b=knots[i];if(t>b.x){continue;}
  let a=knots[i-1u];let w=b.x-a.x;let u=(t-a.x)/w;
  let dy=b.y-a.y;let c=3.0*dy-w*(2.0*a.z+b.z);let d=w*(a.z+b.z)-2.0*dy;
  return vec2f(a.y+u*(w*a.z+u*(c+u*d)),a.z+u*(2.0*c+3.0*u*d)/w);
 }
 return vec2f(0);
}
fn gripSightline(q:vec2f,dir:vec2f,run:f32,r:f32,radius:f32,rise:f32,level:f32)->f32{
 let caster=gripProfile(length(gripOffset(q+dir*run,r))/radius).x;
 return (caster-level)*rise/max(.00001,run);
}
fn rimReflection(finish:CeramicOptics,sd:f32,polishWidth:f32,grad:vec2f,toLight:vec2f,footprint:f32)->f32{
 if(sd>footprint*.5){return 0.0;}

   let lamps=ceramicLamps(finish,toLight);
   if(sd < -polishWidth-footprint*.5){
     let up=vec3f(0,0,1);
     return filteredCeramicGlaze(finish,up,lamps,0,vec4f(0),0,false).a;
   }
   var strength=0.0;var covered=0.0;
   for(var i=0;i<6;i++){
     let dist=sd+((f32(i)+.5)/6.0-.5)*footprint;
     if(dist>0.0){continue;}
     covered+=1.0;

     let edge=clamp(1.0+dist/polishWidth,0.0,1.0);
     let shoulder=ceramicShoulder(edge);
     let normal=normalize(vec3f(grad*shoulder.x,shoulder.y));
     strength+=filteredCeramicGlaze(finish,normal,lamps,0,vec4f(0),0,false).a;
   }
   return strength/max(1.0,covered);
}
fn byteAt(pos:vec2i)->f32{
 let xy=clamp(pos,vec2i(0),vec2i(295,107));let i=u32(xy.y*296+xy.x);
 return (f32((stamp[i/4u]>>((i%4u)*8u))&255u)-128.0)/30.0;
}
fn letter(p:vec2f)->f32{
 let t=(vec2f(p.y,-p.x)+vec2f(37,13.5))*4.0-.5;let i=vec2i(floor(t));let a=fract(t);
 return mix(mix(byteAt(i),byteAt(i+vec2i(1,0)),a.x),mix(byteAt(i+vec2i(0,1)),byteAt(i+vec2i(1,1)),a.x),a.y);
}
`,
  keyShade: /* wgsl */ `${displayWaveWGSL}
${gaussianCoverageWGSL}
fn blurredOutline(p:vec2f,h:vec2f,corner:f32,sigma:f32)->f32{
 let sd=box(p,h,corner);
 let extent=${gaussianExtent.toFixed(1)}*sigma;
 if(sd < -extent){return 1.0;}
 if(sd >= extent){return 0.0;}
 return roundedCoverage(p,h,corner,sigma);
}
// At each height, compare the caster silhouette with the cone from this receiver
// to the softbox. A solid blocks each light direction once along that sightline.
fn solidShade(p:vec2f,h:vec2f,corner:f32,ray:vec2f,bottom:f32,top:f32,lightAbove:f32)->f32{
 if(top<=0.0){return 0.0;}
 var blocked=0.0;
 for(var j=0;j<=5;j++){
  let dz=mountScale*mix(max(0.0,bottom),top,f32(j)/5.0);
  let q=p+ray*dz;
  let sigma=max(.5,dz*${softboxRadius.toFixed(1)}/lightAbove);
  blocked=max(blocked,blurredOutline(q,h,corner,sigma));
  if(blocked==1.0){return 1.0;}
 }
 return blocked;
}
// Average the Gaussian edge over the entire interval between two heights.
// Its antiderivative keeps grazing projections continuous regardless of their length.
fn meanCoverage(a:f32,b:f32)->f32{
 if(min(a,b)>4.0){return 1.0;}
 if(max(a,b)< -4.0){return 0.0;}
 if(abs(b-a)<.01){return normalCDF(.5*(a+b));}
 let fa=a*normalCDF(a)+.39894228*exp(-.5*a*a);
 let fb=b*normalCDF(b)+.39894228*exp(-.5*b*b);
 return clamp((fb-fa)/(b-a),0.0,1.0);
}
fn groundEdge(p:vec2f,ray:vec2f,u:f32,spread:f32)->f32{
 let height=mountScale*(${(deckZ - chassis.size[2]).toFixed(1)}+u*${chassis.size[2].toFixed(1)});
 let q=p+ray*height;
 let d=min(${([
   [drive, -208.2],
   [chassis, 252.2],
 ] as const)
   .map(
     ([part, x]) =>
       `box(q-vec2f(${x},0),vec2f(${part.size[0] / 2},${part.size[1] / 2}),${part.corner}.0)`,
   )
   .join(",")});
 let sigma=max(.5,height*spread);
 return -d/sigma;
}
fn keyShade(p:vec2f,lamp:vec3f,receiver:f32)->f32{
 let lightAbove=lamp.z-mountScale*receiver;
 let ray=(lamp.xy-p)/lightAbove;
 var visibility=0.0;
 for(var i=0u;i<7u;i++){
  let bits=u32(select(f.geo.w,f.extra.x,i>=4u));
  let packed=(bits>>((i%4u)*6u))&63u;
  if(packed==63u){continue;}
  let travel=f32(packed)*.25;
  let dz=${keyTopZ.toFixed(2)}-travel-receiver;if(dz<=.01){continue;}
  let part=array<vec4f,7>(${layout.map(({ centre, shape }) => "vec4f(" + [...centre, shape.size[0] / 2, shape.size[1] / 2].join(",") + ")").join(",")})[i];
  let centre=part.xy;let half=part.zw;
  let corner=array<f32,7>(${layout.map(({ shape }) => shape.corner.toFixed(4)).join(",")})[i];
  if(all(abs(centre-r.pose.xy)<vec2f(.05))){continue;}
  let q=p-centre;
  visibility=max(visibility,solidShade(q,half,corner,ray,27.28-travel-receiver,dz,lightAbove));
 }
 return visibility;
}
`,
  ground: /* wgsl */ ` if(k==6.0){
  var blocked=0.0;
  let spread=${(softboxRadius * groundSpread).toFixed(1)}/lamp.z*mix(.85,1.0,f.geo.x);
  var prev=groundEdge(world,ray,0.0,spread);
  for(var i=1;i<=8;i++){
   let next=groundEdge(world,ray,f32(i)*.125,spread);
   blocked+=.125*meanCoverage(prev,next);
   prev=next;
  }
  let opacity=.30*blocked;
  return vec4f(vec3f(.15,.14,.13)*opacity,opacity);
 }
`,
  housings: /* wgsl */ ` if(shaped && r.shape.w==2.0){
  // Mounted hardware belongs to the recorder assembly, not the aluminum stock.

  let mark=world-vec2f(460.2,121);
  if(abs(mark.x)<13.1 && abs(mark.y)<36.8){
   let sd=letter(mark);
   let grad=vec2f(letter(mark+vec2f(.25,0))-letter(mark-vec2f(.25,0)),letter(mark+vec2f(0,.25))-letter(mark-vec2f(0,.25)))*2.0;
   // Shallow cosine-bottomed cut: tangent at both the face and floor.
   let t=clamp(-sd/1.25,0.0,1.0);
   let depth=.44*.5*(1.0-cos(3.141593*t));
   slope-=grad*(.44*1.570796/1.25)*sin(3.141593*t);
   occlusion*=exp(-.19*depth);
  }
  let kb=panelPocket(world-vec2f(218.2,51),vec2f(202,141),eye,13.6,lamp.xy-world);
  let lcd=panelPocket(world-vec2f(218.2,-147),vec2f(202,45),eye,displayDepth,lamp.xy-world);
  slope+=kb.xy+lcd.xy;
  occlusion*=1.0-.55*max(kb.w,lcd.w);
  occlusion*=1.0-mix(.065,.67,kb.z/13.6)*keyShade(world,lamp,${deckZ.toFixed(1)}-kb.z-lcd.z);
 }
`,
  wheel: /* wgsl */ ` var gripGlint=0.0;
 if(k==1.0){
  let radius=h.x*.08;let rise=radius*1.28;
  var q=p;
  if(r.pose.w>0.0 && length(gripOffset(p,h.x))<radius*${gripSection.at(-1)![0].toFixed(5)}+length(eye)*rise){
   // Walk from the crown toward the disc to see the near wall at a grazing angle.
   var upper=1.0;
   for(var j=0;j<=16;j++){
    let z=1.0-f32(j)/16.0;
    if(gripProfile(length(gripOffset(p+eye*rise*z,h.x))/radius).x>=z){
     var lo=z;
     for(var b=0;b<6;b++){
      let m=.5*(lo+upper);
      if(gripProfile(length(gripOffset(p+eye*rise*m,h.x))/radius).x>=m){lo=m;}else{upper=m;}
     }
     q=p+eye*rise*lo;break;
    }
    upper=z;
   }
  }
  let delta=gripOffset(q,h.x);let t=length(delta)/radius;
  let section=gripProfile(t);
  slope-=unit(delta)*(rise/radius)*section.y;
  let rimEnd=radius*${gripSection[3][0]};
  let rimWidth=rimEnd-radius*${gripSection[0][0]};
  gripGlint=rimReflection(hardwareCeramic,length(delta)-rimEnd,rimWidth,unit(delta),L.xy*120.0,max(.1,fwidth(length(delta))));
  // From this point on the foot, wall or disc, find the highest angle blocked
  // by the same profile used for shading. Compare it to the softbox's angular span.
  let lightXY=rot(lamp.xy-r.pose.xy,-a)-q;
  let lightZ=lamp.z-z-section.x*rise;
  let elevation=atan2(lightZ,max(.001,length(lightXY)));
  let halfAngle=atan2(${softboxRadius.toFixed(1)},length(vec3f(lightXY,lightZ)));
  let reach=(1.0-section.x)*rise/tan(max(.04,elevation-halfAngle));
  if(reach>.001 && length(delta)<radius*${gripSection.at(-1)![0].toFixed(5)}+reach){
   let dir=unit(lightXY);var horizon=0.0;var peak=0.0;
   for(var j=1;j<=24;j++){
    let u=f32(j)/24.0;let run=reach*u*u;
    let angle=gripSightline(q,dir,run,h.x,radius,rise,section.x);
    if(angle>horizon){horizon=angle;peak=u;}
   }
   if(horizon>0.0){
    var lo=max(0.0,peak-1.0/24.0);var hi=min(1.0,peak+1.0/24.0);
    for(var j=0;j<6;j++){
     let u=mix(lo,hi,.333333);let v=mix(lo,hi,.666667);
     let a1=gripSightline(q,dir,reach*u*u,h.x,radius,rise,section.x);
     let a2=gripSightline(q,dir,reach*v*v,h.x,radius,rise,section.x);
     horizon=max(horizon,max(a1,a2));
     if(a1>a2){hi=v;}else{lo=u;}
    }
   }
   let shade=smoothstep(elevation-halfAngle,elevation+halfAngle,atan(horizon));
   occlusion*=1.0-.17*shade;
  }
  tint=vec3f(.795,.792,.785)+grain*.0018;gloss=.098;rough=.258;
 }
`,
  capShade: /* wgsl */ `  if(r.cut.w>0.0){occlusion*=1.0-.27*keyShade(world,lamp,${keyTopZ.toFixed(2)}-travel);}`,
  hardwareShadow: /* wgsl */ `if(k==1.0 && cover<1.0){
    let receiver=v.p-rot(eye,a)*mountScale*19.0;
    let deck=box(receiver,vec2f(${drive.size[0] / 2},${drive.size[1] / 2}),${drive.corner}.0);
    let above=lamp.z-mountScale*${deckZ.toFixed(1)};
    shadow=.32*clamp(.5-deck/aa,0.0,1.0)*solidShade(receiver,h,h.x,(lamp.xy-r.pose.xy-receiver)/above,0.0,19.0,above);
  }
  if(k==8.0){
    let above=lamp.z-mountScale*37.0;
    shadow=.33*solidShade(p,h,r.form.w,(lamp.xy-world)/above,.95,7.75,above);
  }`,
  hardware: /* wgsl */ ` if(k==5.0){tint=vec3f(0);}
 if(k==8.0){
  let x=clamp(round(p.x/4.0),-2.0,2.0)*4.0;
  let rib=p-vec2f(x,clamp(p.y,-6.0,6.0));
  slope+=unit(rib)*(1.0-smoothstep(.48,1.15,length(rib)))*length(rib);
  tint=vec3f(.746,.742,.733);gloss=.1;rough=.31;
 }
 if(k==9.0){
  tint=select(vec3f(.225,.213,.201),recorderOrange,f.geo.x>0.5);
  slope=-.85*edgeDir(p,h,r.form.w)*roll;rough=.43;gloss=.06;
  let lip=box(p-ray*2.25,h,r.form.w);
  occlusion*=1.0-.23*smoothstep(-1.0,1.3,lip);
 }
`,
  reflections: /* wgsl */ ` var glint=0.0;
 if(shaped && r.cut.w>0.0 && !skirt){
   glint=rimReflection(hardwareCeramic,d,r.shape.y,edgeDir(p,h,r.form.w),L.xy*120.0,max(.1,aa));
 }
 c=mix(c,vec3f(.99,.99,.985),max(glint,gripGlint));
 if(k==5.0){
    let q=displayPoint(p,h,r.form.w,eye);
    let sd=box(q,h,r.form.w)+displayInset();
    cover=clamp(.5-sd/aa,0.0,1.0);
    let roll=clamp(1.0+sd/displayRoll,0.0,1.0);
    let depth=displaySurfaceDepth(roll);
    occlusion*=1.0-.55*pocketShadow(q,h,depth,displayDrop,pocketLip(displayDrop),pocketFoot(displayDrop),lamp.xy-world+p-q);
    let px=f.rect.z/r.form.y;
    let toLight=(lamp.xy-world)*px;
    let reflection=rimReflection(displayCeramic,sd*px,displayCeramic.shape.z,edgeDir(q,h,r.form.w),toLight,max(.1,fwidth(sd)*px));
    let base=mix(displayCeramic.colorMode.rgb,vec3f(1),reflection);
    c=mix(base,waveReadout(q,base,(lamp.xy-world)/(lamp.z-mountScale*50.0),aa),mix(1.0,.24,roll*roll));
    let metal=needleSurface(p-eye*displaySurfaceDepth(0.0),eye,L,H,aa);
    let alpha=metal.a+cover*(1.0-metal.a);
    c=mix(c,metal.rgb,metal.a/max(.00001,alpha));
    cover=alpha;
 }
 if(k==1.0){
    let window=normalize(vec3f(rot(vec2f(-.30,-.52),-a),1.0));
    let hFill=normalize(window+Vdir);
    c+=.014*max(N.z,0.0)+.013*pow(max(dot(N,hFill),0.0),18.0);
 }
`,
  bind(
    { element, inputs, signal, requestDraw }: SurfaceBindingContext,
    { form, centre, pitch, mount, parameters }: { form: number[]; centre: number[]; pitch: number; mount: number; parameters: SurfaceParameters },
  ): SurfaceBinding {
    const off = inputs.pointer.subscribe(requestDraw);
    signal.addEventListener("abort", off, { once: true });
    const toggle =
      form[0] === 9 ? element.closest("label")?.querySelector("input") : null;
    const key = element.matches(".key") ? element : null;
    const lit = key || form[0] === 1 || form[0] === 8;
    const ground = form[0] === 6;
    if (lit || ground)
      for (const event of [
        "transitionrun",
        "transitionend",
        "transitioncancel",
        "keydown",
        "keyup",
        "pointerdown",
        "pointerup",
      ])
        element.addEventListener(event, requestDraw, { signal });
    const control =
      key || (lit && element.closest(".bearing, .loop")?.querySelector("input"));
    if (control)
      for (const event of ["focus", "blur"])
        control.addEventListener(event, requestDraw, { signal });
    const stage = element.closest<HTMLElement>(".housing")!;
    const receivers = key || mount === 2;
    const caps = receivers ? [...stage.querySelectorAll(".key")] : [];
    const display = form[0] === 5;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let focus = 0,
      last = 0,
      lastTarget = 0,
      departing = 0,
      departingWeight = 0;
    function displayFocus(x: number, y: number): [number, number, number] {
      const needle = parameters.get(25);
      const localX = x - centre[0],
        localY = y - centre[1];
      const over =
        Math.abs(localX) < form[1] / 2 && Math.abs(localY) < form[2] / 2;
      const target = over
        ? Math.min(
            1,
            Math.max(0, (localX / form[1] + 0.5 - waveStart) / waveWidth),
          )
        : needle;
      const now = performance.now();
      const step = Math.min(45, now - last);
      last = now;
      if (Math.abs(target - lastTarget) > 0.5) {
        departing = focus;
        departingWeight = 1 - departingWeight;
        focus = target;
      }
      lastTarget = target;
      const decay = reduced.matches ? 0 : Math.exp(-step / 62);
      focus = target + (focus - target) * decay;
      departingWeight *= decay;
      if (departingWeight < 0.001) departingWeight = 0;
      if (Math.abs(target - focus) < 0.0004) focus = target;
      if (focus !== target || departingWeight) requestDraw();
      return [focus, departing, departingWeight];
    }
    return {
      frame() {
        const state = key
          ? parseFloat(getComputedStyle(key).getPropertyValue("--travel"))
          : ground
            ? Number(
                getComputedStyle(element).getPropertyValue(
                  "--housing-shadow-focus",
                ),
              )
            : Number(toggle?.checked ?? false);
        const fill = lit
          ? Number(getComputedStyle(element).getPropertyValue("--hover-fill"))
          : 0;
        if (
          (lit || ground) &&
          element.getAnimations().some((a) => a.playState === "running")
        )
          requestDraw();
        const lanes: [number, number] = [0, 0];
        caps.forEach((cap, i) => {
          const depth =
            cap === key
              ? state
              : parseFloat(getComputedStyle(cap).getPropertyValue("--travel"));
          lanes[i >> 2] +=
            (cap.hasAttribute("data-oyn-active") ? Math.round(depth * 4) : 63) *
            2 ** (6 * (i % 4));
        });
        const s = inputs.pointer.getSnapshot();
        if (!s.position)
          return [
            ...restingLight,
            ...(display ? displayFocus(Infinity, Infinity) : [state, ...lanes] as const),
            fill,
          ];
        const rect = stage.getBoundingClientRect();
        const scale =
          bodySize[0] / Math.max(1, pitch ? stage.offsetWidth : rect.width);
        let x = (s.position.x - rect.left - rect.width / 2) * scale,
          y =
            ((s.position.y - rect.top - rect.height / 2) * scale) /
            Math.cos(pitch);
        if (pitch) {
          const a = (8 * Math.PI) / 180;
          [x, y] = [
            x * Math.cos(a) - y * Math.sin(a),
            x * Math.sin(a) + y * Math.cos(a),
          ];
        }
        return [
          bodyCentreX + x,
          y,
          ...(display ? displayFocus(bodyCentreX + x, y) : [state, ...lanes] as const),
          fill,
        ];
      },
    };
  },
};
