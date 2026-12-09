import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { acquireGpuContext, type GpuContext } from './gpu/context.ts';
import { KernelSampler } from './gpu/benchmarkRunner.ts';
import {
  prepareTextureInterpBuiltin,
  prepareTextureInterpManual,
  FLOAT32_FILTER_EMULATED,
} from './benchmarks/textureInterp.ts';
import { runSuite } from './suite.ts';
import { BENCHMARKS } from './catalog.ts';

let ctx: GpuContext;
beforeAll(async () => {
  ctx = await acquireGpuContext();
});
afterAll(() => {
  ctx?.device.destroy();
});

// Small/fast harness for lifecycle tests: the point is resource behavior,
// not throughput.
const harness = { threads: 512, iterations: 8, targetMs: 5, maxIterations: 8 };

test('manual kernel prepares on every device without a degradation marker', async () => {
  const prepared = await prepareTextureInterpManual(ctx, harness);
  expect(prepared.kind).toBe('kernel');
  if (prepared.kind !== 'kernel') return;
  try {
    expect(prepared.degraded).toBeUndefined();
    expect(typeof prepared.release).toBe('function');
    const sampler = new KernelSampler(prepared.harness);
    await sampler.calibrate();
    const ms = await sampler.sample();
    expect(Number.isFinite(ms)).toBe(true);
    expect(ms).toBeGreaterThan(0);
    sampler.destroy();
  } finally {
    prepared.release?.();
  }
});

test('built-in kernel always prepares and flags emulation only without float32-filterable', async () => {
  // Previously this returned a skipped row on feature-less devices; now it
  // must run on every device and annotate its reduced-capability path.
  const prepared = await prepareTextureInterpBuiltin(ctx, harness);
  expect(prepared.kind).toBe('kernel');
  if (prepared.kind !== 'kernel') return;
  try {
    expect(typeof prepared.release).toBe('function');
    if (ctx.info.supportsFloat32Filterable) {
      expect(prepared.degraded).toBeUndefined();
    } else {
      expect(prepared.degraded?.code).toBe(FLOAT32_FILTER_EMULATED);
      expect(prepared.degraded?.message).toMatch(/float32-filterable/);
    }
    const sampler = new KernelSampler(prepared.harness);
    await sampler.calibrate();
    const ms = await sampler.sample();
    expect(Number.isFinite(ms)).toBe(true);
    expect(ms).toBeGreaterThan(0);
    sampler.destroy();
  } finally {
    prepared.release?.();
  }
});

test('a feature-less context forces the built-in kernel onto its emulated, degraded path', async () => {
  // Simulate a device without float32-filterable even when the real device
  // supports it, by overriding only the capability flag the prepare checks.
  const cappedCtx: GpuContext = {
    ...ctx,
    info: { ...ctx.info, supportsFloat32Filterable: false },
  };
  const prepared = await prepareTextureInterpBuiltin(cappedCtx, harness);
  expect(prepared.kind).toBe('kernel');
  if (prepared.kind !== 'kernel') return;
  try {
    expect(prepared.degraded?.code).toBe(FLOAT32_FILTER_EMULATED);
    const sampler = new KernelSampler(prepared.harness);
    await sampler.calibrate();
    expect(await sampler.sample()).toBeGreaterThan(0);
    sampler.destroy();
  } finally {
    prepared.release?.();
  }
});

test('repeated prepare/release cycles destroy every GPU resource and never grow device allocations', async () => {
  const destroyTexture = vi.spyOn(GPUTexture.prototype, 'destroy');
  const destroyBuffer = vi.spyOn(GPUBuffer.prototype, 'destroy');
  const createTexture = vi.spyOn(ctx.device, 'createTexture');
  const createBuffer = vi.spyOn(ctx.device, 'createBuffer');
  const cycles = 4;
  try {
    for (let round = 0; round < cycles; round++) {
      const builtin = await prepareTextureInterpBuiltin(ctx, harness);
      const manual = await prepareTextureInterpManual(ctx, harness);
      expect(builtin.kind).toBe('kernel');
      expect(manual.kind).toBe('kernel');
      if (builtin.kind === 'kernel') builtin.release?.();
      if (manual.kind === 'kernel') manual.release?.();
    }
    // Each preparation creates one texture and two buffers (params + out).
    expect(createTexture).toHaveBeenCalledTimes(2 * cycles);
    expect(createBuffer).toHaveBeenCalledTimes(2 * 2 * cycles);
    // Every created texture/buffer is destroyed exactly once per preparation —
    // no accumulation across rounds, no leaked handle.
    expect(destroyTexture).toHaveBeenCalledTimes(2 * cycles);
    expect(destroyBuffer).toHaveBeenCalledTimes(2 * 2 * cycles);
  } finally {
    destroyTexture.mockRestore();
    destroyBuffer.mockRestore();
    createTexture.mockRestore();
    createBuffer.mockRestore();
  }
});

test('release is idempotent: a second call and a post-failure cleanup do nothing extra', async () => {
  const prepared = await prepareTextureInterpManual(ctx, harness);
  expect(prepared.kind).toBe('kernel');
  if (prepared.kind !== 'kernel') return;
  const destroyTexture = vi.spyOn(GPUTexture.prototype, 'destroy');
  const destroyBuffer = vi.spyOn(GPUBuffer.prototype, 'destroy');
  const firstTextureCalls = destroyTexture.mock.calls.length;
  const firstBufferCalls = destroyBuffer.mock.calls.length;
  try {
    prepared.release?.();
    prepared.release?.();
    prepared.release?.();
    expect(destroyTexture.mock.calls.length).toBe(firstTextureCalls + 1);
    expect(destroyBuffer.mock.calls.length).toBe(firstBufferCalls + 2);
  } finally {
    destroyTexture.mockRestore();
    destroyBuffer.mockRestore();
  }
});

test('using a kernel after release fails with a labeled error instead of touching dead resources', async () => {
  const prepared = await prepareTextureInterpManual(ctx, harness);
  expect(prepared.kind).toBe('kernel');
  if (prepared.kind !== 'kernel') return;
  prepared.release?.();
  // A post-release encode must never reach the GPU: no command encoder needed.
  expect(() => prepared.kind === 'kernel' && prepared.harness.encode({} as GPUComputePassEncoder, 1)).toThrow(
    /after release/,
  );
});

test('resizing the work knob after release fails without writing a destroyed uniform buffer', async () => {
  // No fixed iterations: this preparation exposes the calibration work knob.
  const prepared = await prepareTextureInterpManual(ctx, { threads: 512, targetMs: 5, maxIterations: 8 });
  expect(prepared.kind).toBe('kernel');
  if (prepared.kind !== 'kernel') return;
  const writeBuffer = vi.spyOn(ctx.device.queue, 'writeBuffer');
  try {
    prepared.release?.();
    expect(() => prepared.harness.work?.apply(4)).toThrow(/after release/);
    expect(writeBuffer).not.toHaveBeenCalled();
  } finally {
    writeBuffer.mockRestore();
  }
});

test('both kernels report the same per-sample read accounting for a fair comparison', async () => {
  const builtin = await prepareTextureInterpBuiltin(ctx, harness);
  const manual = await prepareTextureInterpManual(ctx, harness);
  try {
    expect(builtin.kind).toBe('kernel');
    expect(manual.kind).toBe('kernel');
    if (builtin.kind !== 'kernel' || manual.kind !== 'kernel') return;
    // Two vec4<f32> fetches per sample for every variant, so the emulated
    // path gains no accounting advantage from issuing the loads explicitly.
    expect(builtin.meta.amountPerOp).toBe(manual.meta.amountPerOp);
    expect(builtin.meta.amountPerOp).toBe(harness.threads * harness.iterations * 2 * 16);
  } finally {
    if (builtin.kind === 'kernel') builtin.release?.();
    if (manual.kind === 'kernel') manual.release?.();
  }
});

// Metal allows only 32 timestamp query sets per device. Many sequential
// prepare -> sample -> release rounds on one device must keep reusing the
// single shared timer instead of allocating a query set per sampler, and
// every round must still return a finite positive measurement. A fresh
// device (and so a fresh entry in the per-device timer map) keeps the
// query-set count deterministic.
test('repeated sampling rounds share one timer and keep returning stable timings', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('No WebGPU adapter available');
  const features: GPUFeatureName[] = [];
  if (adapter.features.has('timestamp-query' as GPUFeatureName)) features.push('timestamp-query' as GPUFeatureName);
  const device = await adapter.requestDevice({ requiredFeatures: features });
  const isolatedCtx: GpuContext = {
    adapter,
    device,
    info: { ...ctx.info, supportsTimestampQuery: features.length > 0 },
  };
  const createQuerySet = vi.spyOn(device, 'createQuerySet');
  const rounds = 8;
  const timings: number[] = [];
  try {
    for (let round = 0; round < rounds; round++) {
      const prepared = await prepareTextureInterpManual(isolatedCtx, harness);
      expect(prepared.kind).toBe('kernel');
      if (prepared.kind !== 'kernel') return;
      const sampler = new KernelSampler(prepared.harness);
      await sampler.calibrate();
      const ms = await sampler.sample();
      expect(Number.isFinite(ms)).toBe(true);
      expect(ms).toBeGreaterThan(0);
      timings.push(ms);
      sampler.destroy();
      prepared.release?.();
    }
    // One query set for the whole device, no matter how many samplers came
    // and went (zero on a device without timestamp-query support).
    if (features.length > 0) expect(createQuerySet).toHaveBeenCalledTimes(1);
    else expect(createQuerySet).not.toHaveBeenCalled();
    // Timings stay within a 10x band across rounds — repeated setup/teardown
    // doesn't degrade measurement stability.
    expect(Math.max(...timings) / Math.min(...timings)).toBeLessThan(10);
  } finally {
    createQuerySet.mockRestore();
    device.destroy();
  }
});

// End-to-end: consecutive full suites containing both texture kernels must
// finish cleanly every time, with the built-in kernel present in every run
// (degraded rather than skipped on feature-less devices) and stable numbers.
test('consecutive suites both complete the two texture kernels without skipping', async () => {
  const textureBenchmarks = BENCHMARKS.filter((b) => b.id.startsWith('texture-interp-'));
  expect(textureBenchmarks).toHaveLength(2);
  const rounds: Record<string, number[]> = {};
  for (let round = 0; round < 2; round++) {
    const finalRows: { id: string; status: string; metricValue?: number; degraded?: unknown }[] = [];
    for await (const row of runSuite({
      benchmarks: textureBenchmarks,
      computeThreads: 1024,
      targetMs: 10,
      minRounds: 1,
      maxRounds: 1,
      warmups: 0,
      idleMs: 5,
    })) {
      if (row.status === 'running') continue;
      finalRows.push({
        id: row.id,
        status: row.status,
        metricValue: row.metricValue,
        degraded: row.degraded,
      });
    }
    expect(finalRows).toHaveLength(2);
    for (const row of finalRows) {
      expect(row.status, `${row.id} round ${round}`).toBe('ok');
      expect(row.metricValue).toBeGreaterThan(0);
      (rounds[row.id] ??= []).push(row.metricValue!);
      if (row.id === 'texture-interp-builtin' && !ctx.info.supportsFloat32Filterable) {
        expect(row.degraded && (row.degraded as { code: string }).code).toBe(FLOAT32_FILTER_EMULATED);
      }
      if (row.id === 'texture-interp-manual') expect(row.degraded).toBeUndefined();
    }
  }
  // Both rounds measured both kernels; their rates stay within a 4x band.
  for (const values of Object.values(rounds)) {
    expect(values).toHaveLength(2);
    expect(Math.max(...values) / Math.min(...values)).toBeLessThan(4);
  }
}, 120_000);
