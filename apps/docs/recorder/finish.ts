import type { MaterialInstance, StaticData } from "@oyn/core";
import type { bakeShape } from "./shapes";
import type { recorderStudio } from "./recorder-studio";

type Shape = ReturnType<typeof bakeShape>;
type Scene = typeof recorderStudio;
export type FinishProps = {
  scene: Scene; form?: number[]; centre?: number[]; pitch?: number; angle?: number;
  shape?: Shape; stock?: number[]; grain?: number; pixelGrain?: boolean;
  mount?: number; keyShadow?: boolean; position?: number; samples?: Float32Array;
};
// Plan coordinates are Blender units; positive Y points down the face.
import { createParameters } from "@oyn/core";
// Static binding 2: optional assembly engraving, then this shape's edge and dish.
const geometryBytes = new WeakMap<Shape, Map<Uint8Array | undefined, StaticData>>();
const emptyField = { bytes: new Uint8Array(4) };
function withShape(shape: Shape, stampBytes?: Uint8Array) {
  let variants = geometryBytes.get(shape);
  if (!variants) geometryBytes.set(shape, (variants = new Map()));
  if (!variants.has(stampBytes)) {
    const start = stampBytes?.length ?? 0;
    const samples = new Float32Array([...shape.edge, ...shape.slope]);
    const bytes = new Uint8Array(start + samples.byteLength);
    if (stampBytes) bytes.set(stampBytes);
    bytes.set(new Uint8Array(samples.buffer), start);
    variants.set(stampBytes, { bytes });
  }
  return variants.get(stampBytes)!;
}
const makeShader = (scene: Scene) => /* wgsl */ `
struct Frame { viewport:vec4f, rect:vec4f, geo:vec4f, extra:vec4f }
struct Recipe {form:vec4f,pose:vec4f,shape:vec4f,cut:vec4f,color:vec4f,optics:vec4f,textureMode:vec4f${scene.waveLanes ? `,peaks:array<vec4f,${scene.waveLanes}>` : ""}}
@group(0) @binding(0) var<uniform> f:Frame;
@group(0) @binding(1) var<uniform> r:Recipe;
@group(0) @binding(2) var<storage,read> stamp:array<u32>;
struct V{@builtin(position) pos:vec4f,@location(0) p:vec2f}
@vertex fn vertex(@builtin(vertex_index) i:u32)->V {
 let u=array<vec2f,6>(vec2f(0,0),vec2f(1,0),vec2f(0,1),vec2f(0,1),vec2f(1,0),vec2f(1,1))[i];
 let local=(u*f.viewport.xy-f.rect.xy)/f.rect.zw;
 return V(vec4f(u*vec2f(2,-2)+vec2f(-1,1),0,1),(local-.5)*r.form.yz);
}
fn box(p:vec2f,h:vec2f,rad:f32)->f32{
 let q=abs(p)-h+rad;return length(max(q,vec2f(0)))+min(max(q.x,q.y),0.0)-rad;
}
fn rot(p:vec2f,a:f32)->vec2f{return vec2f(cos(a)*p.x-sin(a)*p.y,sin(a)*p.x+cos(a)*p.y);}
fn unit(v:vec2f)->vec2f{return v/max(length(v),.0001);}
fn edgeDir(p:vec2f,h:vec2f,rad:f32)->vec2f{
 let q=abs(p)-h+rad;
 return sign(p)*select(select(vec2f(0,1),vec2f(1,0),q.x>q.y),unit(max(q,vec2f(0))),max(q.x,q.y)>0.0);
}
const mountScale=${(scene.mountScale ?? 1).toFixed(3)};
${scene.engraving ?? ""}
// Ceramic outer lips: a vertical wall meeting a flat face through a quarter-circle.
fn lipRadius(id:u32)->f32{return select(1.61,r.shape.y,id==3u);}
fn sectionAt(id:u32, inward:f32)->vec2f{
 if(id>=2u){
   let rad=lipRadius(id);let c=clamp(1.0-inward/rad,0.0,1.0);
   return vec2f(rad*(1.0-sqrt(1.0-c*c)),asin(c));
 }
 let coord=clamp(inward*8.0,0.0,63.999);
 let i=u32(r.cut.z)+2u*u32(coord);
 let low=vec2f(bitcast<f32>(stamp[i]),bitcast<f32>(stamp[i+1u]));
 let high=vec2f(bitcast<f32>(stamp[i+2u]),bitcast<f32>(stamp[i+3u]));
 return mix(low,high,fract(coord));
}
// The inverse section gives the inset of the horizontal contour at this depth.
fn insetAt(id:u32,depth:f32)->f32{
 if(id>=2u){let rad=lipRadius(id);let t=clamp(1.0-depth/rad,0.0,1.0);return rad*(1.0-sqrt(1.0-t*t));}
 let t=min(255.999,256.0*sqrt(clamp(depth/sectionAt(id,0.0).x,0.0,1.0)));
 let i=u32(r.cut.z)+130u+u32(t);
 return mix(bitcast<f32>(stamp[i]),bitcast<f32>(stamp[i+1u]),fract(t));
}
// Soft visibility for a finite light. The projected silhouette is evaluated on the receiver.
fn occult(distance:f32,penumbra:f32)->f32{return 1.0-smoothstep(-penumbra,penumbra,distance);}
${scene.keyShade ?? ""}
@fragment fn finish(v:V)->@location(0) vec4f{
 let k=r.form.x;let h=r.form.yz*.5;let a=r.pose.z;
 let local=select(v.p,rot(v.p,-a),k==1.0);var p=local;
 let world=r.pose.xy+rot(p,a);let lamp=vec3f(f.viewport.zw,${(scene.lampHeight ?? 455).toFixed(1)});
 let ray=(lamp.xy-world)/lamp.z;
${scene.ground ?? ""}
 var d=box(p,h,r.form.w);let aa=max(fwidth(d),.22);
 var outline=d;
 let shaped=k==10.0;let id=select(2u,u32(r.shape.x),shaped);
 let sampled=shaped || k==1.0;let travel=select(0.0,f.geo.x,shaped);
 let eye=rot(vec2f(-.139173,.990268)*tan(r.pose.w),-a);
 var skirt=false;
 if(sampled && r.pose.w>0.0 && d> -8.2 && d<13.5){
    let height=select(15.4,r.shape.z-travel,shaped);
    var last=0.0;var hit=false;
    outline=100.0;
    for(var j=0;j<=12;j++){
      let t=f32(j)/12.0;let dep=t*t*height;
      let sd=box(local-eye*mountScale*dep,h,r.form.w)+insetAt(id,dep);
      outline=min(outline,sd);
      if(!hit && sd<=0.0){
        var low=last;var high=dep;
        for(var b=0;b<5;b++){let mid=(low+high)*.5;if(box(local-eye*mountScale*mid,h,r.form.w)+insetAt(id,mid)>0.0){low=mid;}else{high=mid;}}
        p=local-eye*mountScale*high;skirt=high>sectionAt(id,0.0).x;hit=true;
      }
      if(hit && outline < -aa){break;}
      last=dep;
    }
    d=box(p,h,r.form.w);
 }
 var cover=clamp(.5-outline/aa,0.0,1.0);
 let z=mountScale*select(select(39.0,58.0,k==1.0),39.0+r.shape.z-travel,shaped && r.cut.w>0.0);
 let L=normalize(vec3f(rot(lamp.xy-world,-a),lamp.z-z));
 let Vdir=vec3f(rot(vec2f(0,sin(r.pose.w)),-a),cos(r.pose.w));
 let H=normalize(L+Vdir);
 var grain=fract(sin(dot(floor(p*2.3),vec2f(12.9898,78.233)))*43758.54)-.5;
 if(r.textureMode.x>0.5){
   let pixel=vec2u(v.pos.xy);
   var seed=(pixel.x*1597334677u) ^ (pixel.y*3812015801u);
   seed=(seed^(seed>>16u))*2246822519u;
   grain=f32((seed^(seed>>13u))>>8u)/16777216.0-.5;
 }
 let bevel=select(select(1.5,4.8,k==1.0),3.5,shaped);
 let roll=1.0-smoothstep(0.0,bevel,-d);
 var slope=edgeDir(p,h,r.form.w)*roll*1.8;
 if(sampled){
   let angle=select(.5*(sectionAt(id,max(0.0,-d-aa*.25)).y+sectionAt(id,max(0.0,-d+aa*.25)).y),1.55,skirt);
   slope=edgeDir(p,h,r.form.w)*tan(angle);
 }
 var tint=vec3f(.656,.654,.651);var gloss=.19;var rough=.39;var occlusion=1.0;
 if(shaped){
  tint=r.color.xyz+grain*r.optics.x;gloss=r.color.w;rough=r.optics.y+grain*r.optics.z;
  tint+=.045*r.optics.w*clamp((200.0-world.y)/400.0,0.0,1.0);
 }
${scene.housings ?? ""}
${scene.wheel ?? ""}
 if(shaped){
${scene.capShade ?? ""}
  let opening=r.cut.x;let barrel=r.cut.y;
  if(opening>0.0){
   let n=p-vec2f(0,clamp(p.y,-barrel,barrel));let dist=length(n);
   let inside=1.0-smoothstep(opening-.55,opening+.55,dist);
   let t=clamp(dist/(opening+.55)*128.0,0.0,127.9999);
   let i=u32(r.cut.z)+select(0u,387u,r.shape.x<2.0)+u32(t);
   slope-=inside*unit(n)*mix(bitcast<f32>(stamp[i]),bitcast<f32>(stamp[i+1u]),fract(t));
   tint-=inside*.004;
  }
 }
${scene.hardware ?? ""}
 let N=normalize(vec3f(slope,1));
 let nl=max(0.0,dot(N,L));
 // Elongated softbox reflected in the normal; rougher finishes broaden its two axes.
 let error=rot(H.xy/max(.16,H.z)-N.xy/max(.16,N.z),a);
 let spread=vec2f(rough+.24,rough);let spec=exp(-.95*dot(error/spread,error/spread));
 // A broad overhead fill wraps around the satin shoulders; the glaze retains a narrower strip.
 var c=tint*(.91+.18*nl)+gloss*spec;
 let sky=clamp((255.0-world.y)/500.0,0.0,1.0);
 if(shaped){
   let reflectedSky=r.optics.w;
   c+=.019*(1.0-min(1.0,reflectedSky))*sky*max(N.z,0.0);
   c-=reflectedSky*(.059*(1.0-sky)+.020*clamp((world.x+150.0)/640.0,0.0,1.0));
 }
${scene.reflections ?? ""}
 // A broad fill on the operable face; keep the key wells and cast shadows untouched.
 let softFill=normalize(vec3f(rot(vec2f(-.30,-.42),-a),1.0));
 c+=f.extra.y*tint*.067*max(0.0,dot(N,softFill));
 var shadow=0.0;
${scene.hardwareShadow ?? ""}
 return vec4f(clamp(c*occlusion,vec3f(0),vec3f(1))*cover,cover+(1.0-cover)*shadow);
}`;

const programs = new WeakMap<Scene, string>();
export const studioFinish = {
  create({
    form,
    centre = [0, 0],
    angle = 0,
    pitch = 0,
    scene,
    shape,
    stock,
    grain = stock?.[4] ?? 0,
    pixelGrain = false,
    mount = 0,
    keyShadow = false,
  }: FinishProps & { form: number[] }): MaterialInstance<FinishProps> {
    if (!programs.has(scene)) programs.set(scene, makeShader(scene));
    const stamp = mount === 2 ? scene.stampBytes : undefined;
    const parameters = createParameters([
      ...form,
      ...centre,
      angle,
      pitch,
      shape?.edge.length ? 0 : 3,
      shape?.lip ?? 1,
      shape?.size[2] ?? 0,
      mount,
      shape?.opening ?? 0,
      shape?.barrel ?? 0,
      (stamp?.length ?? 0) / 4,
      Number(keyShadow),
      ...(stock ?? [0, 0, 0, 0, 0, 0, 0, 0]),
      Number(pixelGrain), 0, 0, 0,
      ...Array((scene.waveLanes ?? 0) * 4).fill(0),
    ]);
    function setGrain(value: number) {
      if (!Number.isFinite(value) || value < 0 || value > 1) throw Error("Invalid grain intensity");
      parameters.set(20, value);
    }
    setGrain(grain);
    const thisMaterial: MaterialInstance<FinishProps> = {
      parameters,
      shader: programs.get(scene)!,
      data: shape ? withShape(shape, stamp) : emptyField,
      passes: ["finish"],
      measurePadding(w, h) {
        if (form[0] === 1 && scene.discPadding) return scene.discPadding(w, h, pitch);
        if (form[0] === 6) return scene.groundPadding(w, h, pitch);
        const margin = form[0] === 8
              ? Math.ceil(w * 0.32)
              : pitch && (shape || form[0] === 1)
                ? Math.ceil((14 * w) / form[1]) + 2
                : 0;
        return { x: margin, y: margin };
      },
      update({ angle = 0, grain = stock?.[4] ?? 0, position, samples }) {
        setGrain(grain);
        parameters.set(6, angle);
        if (position !== undefined) parameters.set(25, position);
        if (samples) samples.forEach((peak, i) => parameters.set(28 + i, peak));
      },
      bind(context) {
        if (scene.bind)
          return scene.bind(context, { form, centre, pitch, mount, parameters });
        const off = context.inputs.pointer.subscribe(context.requestDraw);
        return {
          dispose: off,
          frame(frame) {
            const s = context.inputs.pointer.getSnapshot();
            if (!s.position)
              return [-230, -350, 0];
            const point = frame.toLocal(s.position);
            const pad = thisMaterial.measurePadding(frame.width, frame.height);
            return [
              centre[0] + ((point.x - pad.x) / frame.width - .5) * form[1],
              centre[1] + ((point.y - pad.y) / frame.height - .5) * form[2],
              0,
            ];
          },
        };
      },
    };
    return thisMaterial;
  },
};

export function defineFinish({
  color,
  gloss,
  roughness,
  grain = 0,
  pixelGrain = false,
  roughnessVariation = 0,
  skyResponse = 0,
}: { color: number[]; gloss: number; roughness: number; grain?: number; pixelGrain?: boolean; roughnessVariation?: number; skyResponse?: number }) {
  if (
    color.length !== 3 ||
    ![...color, gloss, roughness, grain, roughnessVariation, skyResponse].every(
      (x) => Number.isFinite(x) && x >= 0 && x <= 1,
    ) ||
    roughness <= roughnessVariation / 2
  )
    throw Error("Invalid finish coefficients");
  const values = [
    ...color,
    gloss,
    grain,
    roughness,
    roughnessVariation,
    skyResponse,
  ];
  return (shape: Shape) => ({
    create(props: FinishProps) {
      return studioFinish.create({
        ...props,
        shape,
        form: [10, ...shape.size.slice(0, 2), shape.corner],
        stock: values,
        pixelGrain,
      });
    },
  });
}
export const aluminumGrain = 0.033;
export const aluminum = defineFinish({
  color: [0.656, 0.654, 0.651],
  gloss: 0.19,
  roughness: 0.39,
  grain: aluminumGrain,
  pixelGrain: true,
  skyResponse: 1,
});
export const porcelain = defineFinish({
  color: [0.806, 0.801, 0.796],
  gloss: 0.073,
  roughness: 0.232,
  grain: 0.003,
  roughnessVariation: 0.024,
});
