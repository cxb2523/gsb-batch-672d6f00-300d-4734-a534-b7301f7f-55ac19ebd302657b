import { glazeWGSL } from './glaze.js';
export const ceramicLightingWGSL = /* wgsl */ `
struct CeramicGeometry {
 normal:vec3f, coverage:f32, position:vec2f, crossVariance:f32, bodyTilt:vec2f, center:vec2f
}
${glazeWGSL}
fn ceramicLightDirection(delta:vec2f,z:f32)->vec3f {
  let v=vec3f(delta,z);
  return v/max(length(v),0.000001f);
}
fn ceramicPigment(m:CeramicOptics)->vec4f {
  return vec4f(m.colorMode.rgb*m.colorMode.a,m.colorMode.a);
}
// One broad light direction per component. Its strength has no distance falloff.
fn ceramicFaceLight(m:CeramicOptics,centerToLight:vec2f,strength:f32)->vec2f {
  let power=m.floating.w;
  return ceramicLightDirection(centerToLight,m.reflection.x).xy*(0.085f*strength*power/(1.0f+power));
}
fn shadeCeramicFace(m:CeramicOptics,normal:vec3f,tilt:vec2f,fill:vec2f,pigment:vec4f,
                    lamps:CeramicLamps,crossVariance:f32)->vec4f {
  let shift=dot(tilt,fill);
  let base=vec4f(pigment.rgb*(1.0f+min(shift,0.0f))
                 +max(shift,0.0f)*(vec3f(1.0f)-0.65f*pigment.rgb),
                 pigment.a+(1.0f-pigment.a)*abs(shift));
  return filteredCeramicGlaze(m,normal,lamps,frame.hdr,base,crossVariance,frame.geometry.w>0.0f);
}
fn lightCeramic(material:CeramicOptics,g:CeramicGeometry,light:vec2f)->vec4f {
  return shadeCeramicFace(material,g.normal,g.bodyTilt,ceramicFaceLight(material,light-g.center,material.shape.w),
                          ceramicPigment(material),ceramicLamps(material,light-g.position),
                          g.crossVariance)*g.coverage;
}
`;
