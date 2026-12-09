export const glazeWGSL = /* wgsl */ `
struct CeramicOptics { shape: vec4f, colorMode: vec4f, optics: vec4f, shadow: vec4f, reflection: vec4f, floating: vec4f, gradient: vec4f, wallLight: vec4f }

fn ceramicHighlight(intensity:f32,hdr:f32)->vec4f {
  let coverage=clamp(intensity,0,1);
  let radiance=select(coverage,intensity,hdr>0);
  return vec4f(vec3f(radiance),coverage);
}

// Air to glaze, unpolarized light. The transmitted cosine follows Snell's law.
const glazeIOR=1.5f;
fn transmittedCosine(c:f32)->f32 {
  return sqrt(1.0f-(1.0f-c*c)/(glazeIOR*glazeIOR));
}
fn glazeFresnel(c:f32,ct:f32)->f32 {
  let s=(c-glazeIOR*ct)/(c+glazeIOR*ct);
  let p=(glazeIOR*c-ct)/(glazeIOR*c+ct);
  return 0.5f*(s*s+p*p);
}

struct CeramicLamp { direction:vec3f, distanceSquared:f32 }
struct CeramicLamps { main:CeramicLamp, side:CeramicLamp }
fn ceramicLamp(offset:vec2f,height:f32)->CeramicLamp {
  let delta=vec3f(offset,max(height,0.0001f));
  let squared=dot(delta,delta);
  return CeramicLamp(delta*inverseSqrt(squared),squared);
}
fn ceramicLamps(m:CeramicOptics,offset:vec2f)->CeramicLamps {
  return CeramicLamps(ceramicLamp(offset,m.reflection.x),ceramicLamp(offset,m.floating.x));
}
fn filteredCeramicGlaze(m:CeramicOptics,n:vec3f,lamps:CeramicLamps,hdr:f32,substrate:vec4f,crossVariance:f32,hovered:bool)->vec4f {
  let viewCos=clamp(n.z,0.0f,1.0f);
  let exitCos=transmittedCosine(viewCos);
  let fresnel=glazeFresnel(viewCos,exitCos);
  let light=lamps.main.direction;
  let ray=reflect(vec3f(0,0,-1),n);

  // Each component filters one emitter: main core, main diffuser, side diffuser.
  let radii=m.gradient.zyx;
  let squared=radii*radii;
  let angular=squared/(vec3f(vec2f(lamps.main.distanceSquared),lamps.side.distanceSquared)+squared);
  let lowDir=lamps.side.direction;
  let delta=ray-light;
  let lowDelta=ray-lowDir;
  let separation=0.5f*vec3f(vec2f(dot(delta,delta)),dot(lowDelta,lowDelta));
  // Pixel filtering accounts for the bevel normal turning across its contour.
  let tangent=vec2f(-n.y,n.x);
  let projection=vec2f(dot(delta.xy,tangent),dot(lowDelta.xy,tangent));
  let parallel=0.5f*projection*projection/max(dot(tangent,tangent),0.00000001f);
  let width=angular+0.002f;
  let filteredWidth=width+crossVariance;
  let image=exp(-parallel.xxy/width-(separation-parallel.xxy)/filteredWidth)
            *angular*inverseSqrt(width*filteredWidth);
  let weights=vec2f(0.84f,0.16f);
  let power=25.0f*m.floating.w;
  let hoverScale=select(1.0f,m.gradient.w,hovered);
  let keyScale=select(0.0f,hoverScale,m.colorMode.w>0.0f);
  let direct=power*keyScale*dot(weights,image.xy)*select(0.0f,1.0f,dot(n,light)>0);
  // A vertical diffuser projects to zero area when viewed straight down.
  let sideImage=length(ray.xy)*image.z*exp(-3.0f*(ray.z-lowDir.z)*(ray.z-lowDir.z));
  let lowExtent=max(sqrt(angular.z),0.0001f);
  let exposed=smoothstep(-lowExtent,lowExtent,dot(n,lowDir));
  let grazing=14.0f*m.floating.w*sideImage*(1.0f-lowDir.z*lowDir.z)*sqrt(angular.z)*exposed;
  // A broad horizon remains visible from every azimuth, including the unlit side.
  let horizon=exp(-3.6f*ray.z*ray.z);
  let room=1.65f*horizon*m.reflection.y;
  let radiance=fresnel*(direct+grazing+room);

  let lightness=dot(m.colorMode.rgb,vec3f(0.2126,0.7152,0.0722));
  let opticalDepth=mix(5.8f,3.5f,lightness);
  let reflected=ceramicHighlight(radiance,hdr);
  // Direct transmission across parallel interfaces. The compositor samples
  // the backdrop at the pixel, neglecting the thin slab's lateral ray shift.
  let through=m.colorMode.w*(1.0f-fresnel)*(1.0f-fresnel)*exp(-opticalDepth/exitCos);
  return reflected+substrate*((1.0f-reflected.a)*(1.0f-through));
}
`;
