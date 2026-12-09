import { groundFrostWGSL } from "./optics.js";
import { insetSurfaceWGSL } from "./inset.js";
import { frameWGSL } from "../shared/frame.js";
import { geometryWGSL } from "./effects/geometry.js";
import { shadowWGSL } from "./effects/shadow.js";
import { ceramicLightingWGSL } from "./effects/ceramic-lighting.js";
import { ceramicGeometryWGSL } from "./effects/ceramic-geometry.js";
import { joinedGeometryWGSL } from "./effects/joined-geometry.js";
export const ceramicWGSL = /* wgsl */ `
${frameWGSL}
${geometryWGSL}
${ceramicLightingWGSL}
${ceramicGeometryWGSL}
@group(0) @binding(1) var<uniform> material: CeramicOptics;
${joinedGeometryWGSL}
${shadowWGSL}
fn ceramicGeometry(in:VertexOut)->CeramicGeometry {
 let halfSize=in.card.zw*0.5;let p=in.local-halfSize;
 let outline=ceramicOutline(halfSize);
 return roundedCeramicGeometry(p,outline,material.shape.z,material.shape.y,in.card.xy+halfSize);
}
${insetSurfaceWGSL}
${groundFrostWGSL}
fn applyElevationBrightness(face:vec4f,coverage:f32)->vec4f {
 let elevation=material.shape.y;
 let darkMode=material.reflection.z>0.0f;
 let shift=clamp(select(elevation,max(-elevation,0.0f),darkMode)*material.optics.w,-1.0f,1.0f);
 let endpoint=select(vec3f(0),max(face.rgb,vec3f(coverage)),shift>0.0f);
 return vec4f(mix(face.rgb,endpoint,abs(shift)),mix(face.a,coverage,abs(shift)));
}
@fragment fn surface(in:VertexOut)->@location(0) vec4f {
 let joins=frame.backlight.zw;
 if(material.shape.y<0){
   let section=insetCeramicSection(in);
   var inset=insetCeramic(in,section,material,vec2f(0));
   if(any(joins!=vec2f(0))){inset=shadeCeramicGroove(inset,ceramicGeometry(in),in,section);}
   return applyElevationBrightness(inset,section.mask);
 }
 let g=ceramicGeometry(in);
 var face=lightCeramic(material,g,frame.viewportLight.zw);
 if(any(joins!=vec2f(0))){face=shadeCeramicGroove(face,g,in,InsetSection());}
 face=applyElevationBrightness(face,g.coverage);
 if(g.coverage>=1.0f){return face;}
 let b=in.card.zw*0.5;
 let shadow=ceramicShadow(in.local-b,in.card.xy+b-frame.viewportLight.zw,material.shape.y,material.shadow,material.optics.x);
 // Only the receiver outside the silhouette can see this surface's shadow,
 // even when the surface has no pigment of its own.
 let frost=groundFrost(in.local-b,geometryShadowDistance(in.local-b),material.shape.y,material.reflection.w,material.optics.z);
 return face+over(vec4f(frost),shadow)*(1-max(g.coverage,face.a));
}
`;
