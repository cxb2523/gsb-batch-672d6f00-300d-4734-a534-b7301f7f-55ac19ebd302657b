import { roundedRectWGSL } from "../../shared/rounded-rect.js";
export const geometryWGSL = /* wgsl */ `
${roundedRectWGSL}
fn surfaceHalfFootprint(d:f32)->f32 { return max(fwidth(d),0.4); }
fn surfaceMask(d:f32)->f32 { let aa=surfaceHalfFootprint(d); return 1-smoothstep(-aa,aa,d); }
fn over(front:vec4f,back:vec4f)->vec4f {return front+back*(1-front.a);}
`;
