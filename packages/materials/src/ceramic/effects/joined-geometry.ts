/** Continue the outer contour through joined edges. Each host owns its slice
 * of the face and receiver, including exactly one half of each groove. */
export const joinedGeometryWGSL = /* wgsl */ `
// Signed edge flags select the axis. Negative flags join along Y.
fn joinAxis()->vec2f {
  return select(vec2f(1,0),vec2f(0,1),any(frame.backlight.zw<vec2f(0)));
}
struct CeramicOutline { offset:vec2f, halfSize:vec2f, radius:f32 }
fn ceramicOutline(b:vec2f)->CeramicOutline {
  let joins=abs(frame.backlight.zw);
  let extension=joins*(max(frame.rect.x,frame.rect.y)+b.x+b.y+2.0f);
  let offset=joinAxis()*(extension.y-extension.x)*0.5f;
  let halfSize=b+joinAxis()*(extension.x+extension.y)*0.5f;
  return CeramicOutline(offset,halfSize,min(frame.geometry.x,min(b.x,b.y)));
}

// The groove lowers the local surface everywhere along the cut. Height
// gradients add, including where the surface turns into the outer bevel.
fn grooveNormal(base:vec3f,slope:vec2f)->vec3f {
  return normalize(vec3f(base.xy+base.z*slope,base.z));
}
fn shadeCeramicGroove(face:vec4f,g:CeramicGeometry,in:VertexOut,section:InsetSection)->vec4f {
  let joins=abs(frame.backlight.zw);
  let axis=joinAxis();
  let size=in.card.zw;
  let span=dot(size,axis);
  let along=dot(in.local,axis);
  let start=joins.x>0 && (joins.y==0 || along<span*0.5f);
  let distance=select(span-along,along,start);
  let radius=min(size.y/24.0f,span/6.0f);
  let lift=0.5f*radius;
  let pixel=1.0f/dot(frame.geometry.yz,axis);
  if(distance>radius+pixel*0.5f || g.coverage==0){return face;}
  let inward=select(1.0f,-1.0f,start);
  var result=vec4f(0);
  for(var i=0;i<4;i++){
    let sampleDistance=abs(distance+((f32(i)+0.5f)*0.25f-0.5f)*pixel);
    if(sampleDistance>=radius){result+=face*0.25f;continue;}
    let u=sampleDistance/radius;
    let nz=sqrt(max(0.0f,1.0f-u*u));
    let depth=radius*nz-lift;
    if(depth<=0){result+=face*0.25f;continue;}
    let across=axis*(inward*u);
    let slope=across/nz;
    var glaze=material;
    glaze.reflection.x+=depth;
    glaze.floating.x+=depth;
    if(material.shape.y<0){
      result+=insetCeramic(in,section,glaze,slope)*0.25f;
      continue;
    }
    var cut=g;
    cut.normal=grooveNormal(g.normal,slope);
    let lit=lightCeramic(glaze,cut,frame.viewportLight.zw);
    // Only the opposing groove wall blocks light across the cut.
    let lamp=ceramicLightDirection(frame.viewportLight.zw-g.position,glaze.reflection.x);
    let ambient=(depth/radius)*(0.16f+0.14f*max(0.0f,-dot(across,lamp.xy)));
    let wall=vec4f(lit.rgb*(1-ambient),lit.a+(g.coverage-lit.a)*ambient);
    result+=wall*0.25f;
  }
  return result;
}
`;
