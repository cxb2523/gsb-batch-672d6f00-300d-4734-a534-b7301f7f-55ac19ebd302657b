export const ceramicBevelWGSL = /* wgsl */ `
// Numerator and denominator of the normalized profile slope: -dz/du.
// Keeping the square root in the vertical component also defines the endpoint.
fn ceramicShoulder(u:f32)->vec2f {
  let u2=u*u;
  return vec2f(1.5f*u2,sqrt(1.0f-u2*u));
}
`;
export const ceramicGeometryWGSL = /* wgsl */ `
${ceramicBevelWGSL}
fn roundedCeramicGeometry(local:vec2f,outline:CeramicOutline,rim:f32,height:f32,center:vec2f)->CeramicGeometry {
  let p=local-outline.offset;
  let b=max(outline.halfSize,vec2f(0.0001f));
  let field=roundedRectField(p,b,outline.radius);
  let d=field.z;
  let coverage=surfaceMask(d);
  let width=min(rim,min(b.x,b.y));
  let rise=clamp(height,0.0f,width);
  let footprint=fwidth(d);
  var normal=vec3f(0,0,1);
  var crossVariance=0.0f;
  let sag=0.12f;
  let crownRadius=max(b.x,b.y);
  if(rise>0.0f){
    // The boundary has a vertical tangent. Shade a covered sample inside its pixel.
    let u=clamp(1.0f+min(d,-0.5f*footprint)/width,0.0f,1.0f);
    let shoulder=ceramicShoulder(u);
    // One curvature in CSS pixels keeps the face round under a circular lamp.
    let xy=p/crownRadius;
    let crown=1.0f-sag*dot(xy,xy);
    let crownSlope=2.0f*sag*xy/crownRadius;
    // Differentiate crown * shoulder height before normalizing.
    let slope=crown*field.xy*(shoulder.x/width)+crownSlope*shoulder.y*shoulder.y;
    normal=normalize(vec3f(rise*slope,shoulder.y));
    // Differentiate the shoulder inclination atan(k*u²/sqrt(1-u³)).
    // The reflected ray turns twice as far. A unit tent filter has variance 1/6.
    let k=1.5f*rise*crown/width;
    let h2=shoulder.y*shoulder.y;
    let kU2=k*u*u;
    let normalTurn=k*u*(1.5f+0.5f*h2)*footprint
                   /max(0.000001f,width*shoulder.y*(h2+kU2*kU2));
    crossVariance=(2.0f/3.0f)*normalTurn*normalTurn;
  }
  // Broad fill uses the crown slope relative to its slope at full rise.
  // The quadratic crown's common curvature cancels in this ratio.
  let tilt=(p/b)*(rise/max(width,0.0001f));
  let bodyTilt=tilt*inverseSqrt(1.0f+dot(tilt,tilt));
  return CeramicGeometry(normal,coverage,center+local,crossVariance,bodyTilt,center);
}
`;
