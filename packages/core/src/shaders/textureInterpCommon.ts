/**
 * WGSL shared by every texture-interpolation kernel in this folder.
 *
 * `sampleRepeatLinear` is the exact shader-side definition of normalized
 * texture sampling with a linear filter and `repeat` addressing, evaluated by
 * hand for a 1-row 2D texture:
 *
 * - Texel centers sit at `(i + 0.5) / width` in normalized coordinate space
 *   (the half-texel convention), so a coordinate `u` maps to the continuous
 *   texel-space position `u * width - 0.5`.
 * - Linear filtering lerps the two texel centers bracketing that position.
 * - Repeat addressing wraps both neighbours back into `[0, width)`, so the
 *   pair spanning the right edge is `(width - 1, 0)` and the interpolation is
 *   continuous across the seam — clamping there instead would pin every
 *   over-edge sample to the border texel and diverge from the hardware path.
 *
 * The manual kernel and the built-in kernel's no-feature emulation call this
 * verbatim, so their results match the hardware `textureSampleLevel` path
 * one-for-one (up to the texture unit's filtering precision).
 */
export const textureInterpRepeatLinearWgsl = /* wgsl */ `
// Repeat-wrapped linear interpolation of a 1-row 2D texture at normalized
// coordinate u. Equivalent to textureSampleLevel with a linear + repeat
// sampler at LOD 0, evaluated manually from two unfiltered textureLoads.
fn sampleRepeatLinear(tex: texture_2d<f32>, u: f32, width: u32) -> vec4<f32> {
  // Normalized filtering places texel centers at (i + 0.5) / width.
  let pos = u * f32(width) - 0.5;
  let base = i32(floor(pos));
  let w = i32(width);
  // Euclidean modulo keeps the left index in [0, width) even for the
  // negative positions produced just past the left seam.
  let i0 = u32(((base % w) + w) % w);
  let i1 = (i0 + 1u) % width;
  let frac = pos - floor(pos);
  let a = textureLoad(tex, vec2<u32>(i0, 0u), 0);
  let b = textureLoad(tex, vec2<u32>(i1, 0u), 0);
  return mix(a, b, frac);
}
`;
