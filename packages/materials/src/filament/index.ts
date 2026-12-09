import { createParameters, type Material } from "@oyn/core";
import { parseColor } from "../shared/color.js";
import { frameWGSL } from "../shared/frame.js";
import { pointerLight } from "../shared/pointerLight.js";

/** Two joined cubic Bézier segments in host-relative coordinates. */
type Point = readonly [number, number];
export type FilamentProps = {
  points: readonly [Point, Point, Point, Point, Point, Point, Point];
  color?: string;
  radius: number;
};
const shader = /* wgsl */ `
${frameWGSL}
struct Params{pigment:vec4f, shape:vec4f, points:array<vec4f,7>}
@group(0) @binding(1) var<uniform> params:Params;
fn curve(t:f32,k:u32)->vec2f{
 let a=mix(params.points[k].xy,params.points[k+1u].xy,t);
 let b=mix(params.points[k+1u].xy,params.points[k+2u].xy,t);
 let c=mix(params.points[k+2u].xy,params.points[k+3u].xy,t);
 return mix(mix(a,b,t),mix(b,c,t),t)*frame.rect.zw;
}
@fragment fn filament(v:VertexOut)->@location(0) vec4f{
 let r=max(0.25,params.shape.x*min(v.card.z,v.card.w));
 var nearest=vec2f(100000.0); var a=curve(0.0,0u);
 for(var i=0u;i<48u;i++){
   let b=curve(f32(i%24u+1u)/24.0,(i/24u)*3u);
   let ab=b-a;let ap=v.local-a;
   let delta=ap-ab*clamp(dot(ap,ab)/max(0.0001,dot(ab,ab)),0.0,1.0);
   if(dot(delta,delta)<dot(nearest,nearest)){nearest=delta;} a=b;
 }
 let dist=length(nearest);let cover=1.0-smoothstep(r-0.5,r+0.5,dist);
 let n=normalize(vec3f(nearest/r,sqrt(max(0.001,1.0-dist*dist/(r*r)))));
 let light=normalize(vec3f(frame.viewportLight.zw-v.local,frame.geometry.w));
 let shade=0.86+0.17*dot(n,light)+0.08*pow(max(0.0,dot(n,normalize(light+vec3f(0,0,1)))),8.0);
 let shadowDistance=length(nearest+light.xy*r*1.2)-r;
 let shadow=0.19/(1.0+exp(clamp(shadowDistance/max(0.5,0.46*r),-18.0,18.0)));
 return vec4f(params.pigment.rgb*shade*cover,cover+(1.0-cover)*shadow)*params.pigment.a;
}`;
export const filament: Material<FilamentProps> = {
  create(initial) {
    const parameters = createParameters(Array(36).fill(0));
    function update({ points, radius, color = "#e9e9ea" }: FilamentProps) {
      if (
        !Array.isArray(points) ||
        points.length !== 7 ||
        !points.every(
          (p) =>
            Array.isArray(p) &&
            p.length === 2 &&
            p.every(
              (v) => Number.isFinite(v) && Number.isFinite(Math.fround(v)),
            ),
        ) ||
        !(Number.isFinite(radius) && radius > 0 && radius <= 0.5)
      )
        throw Error(
          "Filament requires seven finite points and a relative radius in (0, 0.5].",
        );
      const pigment = parseColor(color);
      pigment.forEach((v, i) => parameters.set(i, v));
      const resize = parameters.get(4) !== Math.fround(radius);
      parameters.set(4, radius);
      points.forEach(([x, y], i) => {
        parameters.set(8 + i * 4, x);
        parameters.set(9 + i * 4, y);
      });
      if (resize) return "layout" as const;
    }
    const padding = (w: number, h: number) =>
      Math.ceil(Math.min(w, h) * parameters.get(4) * 4);
    update(initial);
    return {
      parameters,
      update,
      shader,
      passes: ["filament"],
      measurePadding: (w, h) => {
        const p = padding(w, h);
        return { x: p, y: p };
      },
      bind(context) {
        const light = pointerLight(context);
        return {
          frame(f) {
            const [x, y, z] = light(f, padding(f.width, f.height));
            return [x, y, 0, z];
          },
        };
      },
    };
  },
};
