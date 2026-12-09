export const roundedRectWGSL = /* wgsl */ `
// xy is the outward distance gradient, z is the signed CSS outline distance.
fn roundedRectField(p:vec2f,halfSize:vec2f,radius:f32)->vec3f {
  let q=abs(p)-halfSize+radius;
  let arc=max(q,vec2f(0));
  let lengthToCorner=length(arc);
  let side=select(vec2f(0,1),vec2f(1,0),q.x>q.y);
  let outward=select(side,arc/max(lengthToCorner,0.000001f),lengthToCorner>0);
  return vec3f(sign(p)*outward,lengthToCorner+min(max(q.x,q.y),0)-radius);
}
fn roundedRect(p:vec2f,halfSize:vec2f,radius:f32)->f32 {
  return roundedRectField(p,halfSize,radius).z;
}
`;
