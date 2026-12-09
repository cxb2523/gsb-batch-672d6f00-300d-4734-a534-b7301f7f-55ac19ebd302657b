import { textureInterpRepeatLinearWgsl } from './textureInterpCommon.ts';

/**
 * Software-emulated stand-in for {@link textureInterpBuiltinWgsl}, used when
 * the device lacks `float32-filterable` so the built-in benchmark still
 * produces a comparable row instead of being skipped.
 *
 * It deliberately keeps the hardware kernel's binding numbering (params 0,
 * texture 1, output 3) so the benchmark preparation code is identical; the
 * sampler's slot (binding 2) simply has no resource bound, which WebGPU
 * allows because no shader declaration references it. Every sample takes the
 * same two `textureLoad` neighbour fetches (see
 * {@link textureInterpRepeatLinearWgsl}) as the manual kernel, so per-sample
 * read accounting stays identical across all three variants and the results
 * match the hardware path, including repeat-wrapped seam transitions.
 */
export const textureInterpBuiltinEmulatedWgsl = /* wgsl */ `
struct Params {
  threads: u32,
  iterations: u32,
  texelCount: u32,
};

const STEP: f32 = 0.25;

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(3) var<storage, read_write> out: array<f32>;

${textureInterpRepeatLinearWgsl}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let t = gid.x;
  if (t >= params.threads) { return; }
  let phase = f32(t) / f32(params.threads);
  let stepNorm = STEP / f32(params.texelCount);
  var sum: vec4<f32> = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  for (var i: u32 = 0u; i < params.iterations; i = i + 1u) {
    let u = fract(phase + f32(i) * stepNorm);
    sum = sum + sampleRepeatLinear(tex, u, params.texelCount);
  }
  out[t] = sum.x + sum.y + sum.z + sum.w;
}
`;
