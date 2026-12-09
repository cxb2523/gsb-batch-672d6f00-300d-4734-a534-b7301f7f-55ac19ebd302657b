export const insetSurfaceWGSL = /* wgsl */ `
// The opening is sharp. At the floor both slope and curvature reach zero.
fn insetProfile(distance:f32,width:f32,depth:f32)->vec3f {
  if(distance<0 || (width==0 && distance==0)){return vec3f(0,0,1);}
  if(distance>=width){return vec3f(depth,0,1);}
  let u=sqrt(distance/width);
  let v=1-u;
  let v2=v*v;
  return vec3f(depth*(1-v2*v),3*depth*v2,2*width*u);
}
struct InsetSection { distance:f32, halfFootprint:f32, mask:f32, facing:vec2f, width:f32 }
fn insetCeramicSection(in:VertexOut)->InsetSection {
  let halfSize=in.card.zw*0.5;
  let outline=ceramicOutline(halfSize);
  let p=in.local-halfSize-outline.offset;
  let field=roundedRectField(p,outline.halfSize,outline.radius);
  let silhouette=field.z;
  let width=min(material.wallLight.z,max(min(halfSize.x,halfSize.y)-1.0f,0.0f));
  return InsetSection(-silhouette,surfaceHalfFootprint(silhouette),surfaceMask(silhouette),-field.xy,width);
}
fn insetCeramic(in:VertexOut,section:InsetSection,material:CeramicOptics,grooveSlope:vec2f)->vec4f {
  let depth=-material.shape.y;
  let toLight=frame.viewportLight.zw-(in.card.xy+in.local);
  let halfSize=in.card.zw*0.5f;
  let drop=insetProfile(section.distance,section.width,depth).x;
  var optics=material;
  optics.floating.x+=drop;
  optics.reflection.x+=drop;
  let lamps=ceramicLamps(optics,toLight);
  let fill=ceramicFaceLight(material,frame.viewportLight.zw-(in.card.xy+halfSize),material.optics.y);
  let base=ceramicPigment(optics);
  // Integrate normals over the covered part of the pixel inside the opening.
  var surface=vec4f(0);
  // All samples on the level floor have the same normal, including a groove's slope.
  let start=max(0.0f,section.distance-section.halfFootprint);
  let end=max(0.0f,section.distance+section.halfFootprint);
  let samples=select(4,1,start>=section.width);
  for(var i=0;i<samples;i++){
    let distance=mix(start,end,(f32(i)+0.5f)/f32(samples));
    let tangent=insetProfile(distance,section.width,depth).yz;
    let normal=grooveNormal(vec3f(section.facing*tangent.x,tangent.y),grooveSlope);
    surface+=shadeCeramicFace(optics,normal,normal.xy,fill,base,lamps,0.0f);
  }
  surface/=f32(samples);
  if(material.wallLight.x>0){
    let local=in.local/(in.card.zw*0.5f)-1.0f;
    let distance=section.distance;
    let band=exp(-distance*distance/36.0f)*smoothstep(0.0f,1.0f,distance);
    let ends=1.0f-smoothstep(0.0f,0.7f,abs(local.x-material.wallLight.y));
    let strength=0.85f;
    let glow=strength*band*ends*smoothstep(0.0f,0.55f,local.y);
    surface=over(ceramicHighlight(glow,frame.hdr),surface);
  }
  return surface*section.mask;
}
`;
