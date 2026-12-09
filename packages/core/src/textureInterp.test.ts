import { expect, test } from 'vitest';
import { textureInterpManualWgsl } from './shaders/textureInterpManual.ts';
import { textureInterpBuiltinWgsl } from './shaders/textureInterpBuiltin.ts';
import { textureInterpBuiltinEmulatedWgsl } from './shaders/textureInterpBuiltinEmulated.ts';
import { textureInterpRepeatLinearWgsl } from './shaders/textureInterpCommon.ts';
import { FLOAT32_FILTER_EMULATED } from './benchmarks/textureInterp.ts';

// The hardware sampler's contract the software paths must reproduce: linear
// filter weights with repeat addressing and the half-texel center offset.
test('manual and emulated shaders share one repeat-wrapped linear interpolation definition', () => {
  expect(textureInterpManualWgsl).toContain(textureInterpRepeatLinearWgsl);
  expect(textureInterpBuiltinEmulatedWgsl).toContain(textureInterpRepeatLinearWgsl);
  // Both software paths invoke the shared helper inside their scan loop.
  expect(textureInterpManualWgsl).toContain('sampleRepeatLinear(tex, u, params.texelCount)');
  expect(textureInterpBuiltinEmulatedWgsl).toContain('sampleRepeatLinear(tex, u, params.texelCount)');
});

test('seam math wraps both neighbours instead of clamping at the border', () => {
  // Euclidean modulo for the left index (handles negative positions past the
  // left seam) and a plain wrap for the right neighbour, which becomes texel
  // 0 at the right seam rather than re-reading the border texel.
  expect(textureInterpRepeatLinearWgsl).toContain('((base % w) + w) % w');
  expect(textureInterpRepeatLinearWgsl).toContain('(i0 + 1u) % width');
  // No clamp-to-edge anywhere in the shared definition.
  expect(textureInterpRepeatLinearWgsl).not.toMatch(/clamp/i);
});

test('emulated built-in keeps the hardware kernel binding layout with no sampler slot', () => {
  // Output remains at binding 3, texture at 1, params at 0 — identical to the
  // hardware kernel — and binding 2 (sampler) is simply absent. Assert
  // against code with comments stripped, since the helper's comment explains
  // the equivalence in terms of textureSampleLevel without calling it.
  const code = textureInterpBuiltinEmulatedWgsl.replace(/\/\/.*$/gm, '');
  expect(code).toMatch(/@binding\(0\) var<uniform> params/);
  expect(code).toMatch(/@binding\(1\) var tex/);
  expect(code).toMatch(/@binding\(3\) var<storage/);
  // No sampler resource and no texture-unit sampling call in the WGSL code.
  expect(code).not.toMatch(/: sampler\b/);
  expect(code).not.toMatch(/textureSampleLevel/);

  const hardware = textureInterpBuiltinWgsl.replace(/\/\/.*$/gm, '');
  expect(hardware).toMatch(/@binding\(2\) var samp: sampler/);
  expect(hardware).toMatch(/textureSampleLevel/);
});

test('manual and emulated shaders use the same scan trajectory as the hardware kernel', () => {
  for (const source of [textureInterpManualWgsl, textureInterpBuiltinEmulatedWgsl]) {
    expect(source).toContain('const STEP: f32 = 0.25;');
    expect(source).toContain('let u = fract(phase + f32(i) * stepNorm);');
  }
  expect(textureInterpBuiltinWgsl).toContain('let u = fract(phase + f32(i) * stepNorm);');
});

test('the degradation code is a stable identifier for the emulated path', () => {
  expect(FLOAT32_FILTER_EMULATED).toBe('float32-filter-emulated');
});
