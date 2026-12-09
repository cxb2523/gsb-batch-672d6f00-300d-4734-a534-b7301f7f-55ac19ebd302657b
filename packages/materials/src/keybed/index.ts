import { createParameters, type Material } from "@oyn/core";
import { roundedRectWGSL } from "../shared/rounded-rect.js";
import { frameWGSL } from "../shared/frame.js";
import { parseColor } from "../shared/color.js";
import { pointerLight } from "../shared/pointerLight.js";

/** Axis-aligned blocker coordinates, corner radius and height in CSS pixels of the receiving host. */
export type RaisedFootprint = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
  rise: number;
}>;
export type KeybedProps = {
  color?: string;
  blocks: readonly RaisedFootprint[];
};
const capacity = 32;
const shader = /* wgsl */ `
${frameWGSL}
${roundedRectWGSL}
struct Block {rect:vec4f, profile:vec4f}
struct Bed {color:vec4f, count:vec4f, blocks:array<Block,${capacity}>}
@group(0) @binding(1) var<uniform> bed:Bed;
fn sampleBed(p:vec2f,size:vec2f)->vec4f{
 let lamp=(frame.viewportLight.zw-p)/frame.geometry.w;
 var receiverZ=0.0;
 var receiverNormal=vec3f(0,0,1);
 var wallID=33u;
 for(var i=0u;i<u32(bed.count.x);i++){
   let b=bed.blocks[i];let h=b.rect.zw*0.5;let q=p-b.rect.xy-h;
   let r=min(b.profile.x,min(h.x,h.y));let field=roundedRectField(q,h,r);let d=field.z;
   if(d < -1.0){return vec4f(bed.color.rgb*bed.color.a,bed.color.a);}
   // A drafted sidewall widens toward the floor. Adjacent walls share one receiver.
   let run=b.profile.y*0.24;
   if(run>0.0 && d<run){
     let height=b.profile.y*(1.0-clamp(d/run,0.0,1.0));
     if(height>receiverZ){receiverZ=height;wallID=i;receiverNormal=normalize(vec3f(field.xy,0.24));}
   }
 }
 var sun=1.0;
 var horizons:array<f32,8>;
 for(var i=0u;i<u32(bed.count.x);i++){
  let b=bed.blocks[i];let h=b.rect.zw*0.5;
  let q=p-b.rect.xy-h;let r=min(b.profile.x,min(h.x,h.y));let z=b.profile.y-receiverZ;
  let field=roundedRectField(q,h,r);let d=field.z;
  if(d>z*(8.0+length(lamp))+1.0 || z<=0.0 || i==wallID){continue;}
  // The DOM face covers its interior; only exposed substrate receives light.
  let n=field.xy;
  let clearance=max(d,0.04);
  for(var j=0u;j<8u;j++){
    let a=(f32(j)+0.5)*0.785398163;
    let toward=-dot(n,vec2f(cos(a),sin(a)));
    horizons[j]=max(horizons[j],z*toward/clearance);
  }
  // Sweep toward the source through the blocker height, including rounded junctions.
  let shift=lamp*z;
  let ray=min(d,min(roundedRect(q+shift*0.5,h,r),roundedRect(q+shift,h,r)));
  let spread=max(0.22,z*0.22);
  sun=min(sun,smoothstep(-spread,spread,ray));
 }
 var sky=0.0;
 for(var j=0u;j<8u;j++){sky+=0.125/(1.0+horizons[j]*horizons[j]);}
 let lambert=max(0.0,dot(receiverNormal,normalize(vec3f(lamp,1.0))));
 let lit=0.09+0.51*sky*(0.48+0.52*receiverNormal.z)+0.40*sun*lambert;
 let outer=roundedRect(p-size*0.5,size*0.5,min(frame.geometry.x,min(size.x,size.y)*0.5));
 let alpha=(1.0-smoothstep(-0.5,0.5,outer))*bed.color.a;
 return vec4f(bed.color.rgb*lit*alpha,alpha);
}
@fragment fn recess(v:VertexOut)->@location(0) vec4f{
 let sampleOffset=0.25*vec2f(dpdx(v.local.x),dpdy(v.local.y));
 let a=sampleOffset;let b=a*vec2f(-1,1);
 return 0.25*(sampleBed(v.local+a,v.card.zw)+sampleBed(v.local-a,v.card.zw)+sampleBed(v.local+b,v.card.zw)+sampleBed(v.local-b,v.card.zw));
}`;
export const keybed: Material<KeybedProps> = {
  create(initial) {
    const parameters = createParameters(Array(8 + 8 * capacity).fill(0));
    function update({ color = "#d6d7d9", blocks }: KeybedProps) {
      const pigment = parseColor(color);
      if (
        !Array.isArray(blocks) ||
        blocks.length > capacity ||
        !blocks.every(
          (b) =>
            b &&
            [b.x, b.y, b.width, b.height, b.radius, b.rise].every(
              (v) => Number.isFinite(v) && Number.isFinite(Math.fround(v)),
            ) &&
            b.width >= 0 &&
            b.height >= 0 &&
            b.radius >= 0 &&
            b.rise >= 0,
        )
      )
        throw Error(
          "Expected up to 32 finite keybed footprints with nonnegative dimensions.",
        );
      pigment.forEach((v, i) => parameters.set(i, v));
      parameters.set(4, blocks.length);
      blocks.forEach((b, i) =>
        [b.x, b.y, b.width, b.height, b.radius, b.rise].forEach((v, j) =>
          parameters.set(8 + i * 8 + j, v),
        ),
      );
    }
    update(initial);
    return {
      parameters,
      update,
      shader,
      passes: ["recess"],
      measurePadding: () => ({ x: 0, y: 0 }),
      bind(context) {
        let radius = "0";
        const light = pointerLight(context);
        return {
          measure() {
            radius = getComputedStyle(context.element).borderTopLeftRadius;
          },
          frame(f) {
            const [x, y, z] = light(f, 0);
            return [
              x,
              y,
              parseFloat(radius) *
                (radius.endsWith("%") ? Math.min(f.width, f.height) / 100 : 1),
              z,
            ];
          },
        };
      },
    };
  },
};
