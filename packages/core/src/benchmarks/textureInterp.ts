import type { GpuContext } from '../gpu/context.ts';
import type { WorkKnob } from '../gpu/benchmarkRunner.ts';
import { createUniformBuffer, createEmptyStorageBuffer } from '../gpu/buffers.ts';
import { createFloat32Texture } from '../gpu/textures.ts';
import { mulberry32 } from '../data/generate.ts';
import { createPipeline, prepareKernelBenchmark, type BenchmarkMeta, type PreparedBenchmark } from './common.ts';
import type { FlopsHarnessConfig } from './flopsCommon.ts';
import type { Degradation } from '../types.ts';
import { textureInterpBuiltinWgsl } from '../shaders/textureInterpBuiltin.ts';
import { textureInterpBuiltinEmulatedWgsl } from '../shaders/textureInterpBuiltinEmulated.ts';
import { textureInterpManualWgsl } from '../shaders/textureInterpManual.ts';

/** Texels in the small texture both kernels sweep across. Small enough to comfortably fit any GPU's 2D width limit. */
const TEXEL_COUNT = 4096;
const DEFAULT_THREADS = 1024 * 1024;
const DEFAULT_ITERATIONS = 256;
const DEFAULT_MIN_ITERATIONS = 16;

/**
 * Stable, machine-readable code stamped on the built-in kernel's result row
 * when the device can't filter `rgba32float` in hardware and the emulated
 * path takes over.
 */
export const FLOAT32_FILTER_EMULATED = 'float32-filter-emulated';

const FLOAT32_FILTER_DEGRADATION: Degradation = {
  code: FLOAT32_FILTER_EMULATED,
  message:
    'Device/browser lacks the "float32-filterable" feature: linear filtering is emulated in-shader from two textureLoad fetches instead of the texture unit.',
};

function generateTexelData(texelCount: number, seed = 4242): Float32Array {
  const rand = mulberry32(seed);
  const data = new Float32Array(texelCount * 4);
  for (let i = 0; i < data.length; i++) data[i] = rand() * 2 - 1;
  return data;
}

interface TextureInterpSpec {
  id: string;
  /** WGSL used on a device that supports the preferred (hardware) path. */
  wgsl: string;
  /**
   * Builtin path samples through a filtering sampler at binding 2 (out moves
   * to binding 3); the manual path has no sampler and `textureLoad`s the
   * texture directly.
   */
  useSampler: boolean;
  /**
   * Present only for the built-in path: WGSL that reproduces the hardware
   * kernel in software, run when `float32-filterable` is unavailable, plus
   * the degradation stamped on its result row.
   */
  emulated?: { wgsl: string; degradation: Degradation };
}

/**
 * Shared runner for the two texture-interpolation kernels: same texture,
 * same "zoom in" linear scan, same Params{threads,iterations,texelCount}
 * uniform — only the WGSL (and whether a sampler is bound) differs.
 *
 * Every texture/buffer/sampler created here is tracked and released through
 * the returned `release`, so preparing and tearing down benchmarks in a loop
 * never accumulates GPU memory. `release` is idempotent.
 */
async function prepareTextureInterp(
  ctx: GpuContext,
  spec: TextureInterpSpec,
  harness: FlopsHarnessConfig = {},
): Promise<PreparedBenchmark> {
  const threads = harness.threads ?? DEFAULT_THREADS;
  const maxIterations = harness.iterations ?? DEFAULT_ITERATIONS;
  const metaAtWork = (iterations: number): BenchmarkMeta => ({
    id: spec.id,
    category: 'bandwidth',
    rows: threads,
    cols: iterations,
    // Two vec4<f32> texel fetches per sample (the interpolation pair). The
    // hardware texture unit reads the same pair internally, and the emulated
    // path issues them explicitly — the same accounting for every variant so
    // the kernels compare directly without a read-count advantage.
    amountPerOp: threads * iterations * 2 * 16,
  });
  const meta = metaAtWork(maxIterations);

  // The built-in kernel prefers fixed-function filtering but degrades to the
  // shared software implementation instead of disappearing from the suite on
  // a device without float32-filterable. The manual kernel always textureLoads.
  const emulating = Boolean(spec.emulated && !ctx.info.supportsFloat32Filterable);
  const wgsl = emulating ? spec.emulated!.wgsl : spec.wgsl;
  const degraded = emulating ? spec.emulated!.degradation : undefined;
  const useSampler = spec.useSampler && !emulating;

  const { device } = ctx;
  // Everything this preparation owns with an explicit lifetime. GPUSampler
  // has no destroy() in WebGPU (it is reclaimed by the device), so it is
  // tracked only through the bind group and dies once the device drops it.
  const owned: Array<GPUBuffer | GPUTexture> = [];
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    // Destroy in reverse creation order; every handle's destroy() is itself
    // idempotent, so a partially-failed preparation is safe to clean up.
    for (let i = owned.length - 1; i >= 0; i--) owned[i]!.destroy();
  };

  try {
    const pipeline = await createPipeline(device, spec.id, wgsl);
    const paramsBuf = createUniformBuffer(device, new Uint32Array([threads, maxIterations, TEXEL_COUNT]), 'params');
    owned.push(paramsBuf);
    const texture = createFloat32Texture(device, generateTexelData(TEXEL_COUNT), TEXEL_COUNT, 'texel-data');
    owned.push(texture);
    const outBuf = createEmptyStorageBuffer(device, threads * 4, 'out');
    owned.push(outBuf);

    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: paramsBuf } },
      { binding: 1, resource: texture.createView() },
    ];
    if (useSampler) {
      // Samplers are device-managed (no destroy()); dropping this handle once
      // the preparation releases is enough for the device to reclaim it.
      const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear', addressModeU: 'repeat' });
      entries.push({ binding: 2, resource: sampler }, { binding: 3, resource: { buffer: outBuf } });
    } else if (spec.useSampler) {
      // Emulated built-in keeps the hardware kernel's layout: output stays at
      // binding 3 and the sampler's slot 2 is simply left unbound.
      entries.push({ binding: 3, resource: { buffer: outBuf } });
    } else {
      entries.push({ binding: 2, resource: { buffer: outBuf } });
    }
    const bindGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });

    // An explicit `iterations` pins the trip count; otherwise let the sampler size it.
    const work: WorkKnob | undefined =
      harness.iterations === undefined
        ? {
            min: Math.min(maxIterations, DEFAULT_MIN_ITERATIONS),
            max: maxIterations,
            apply: (iterations) => {
              if (released) throw new Error(`Benchmark "${spec.id}" cannot be resized after release().`);
              device.queue.writeBuffer(paramsBuf, 0, new Uint32Array([threads, iterations, TEXEL_COUNT]));
            },
          }
        : undefined;

    const prepared = prepareKernelBenchmark({
      ...meta,
      ctx,
      workgroupsPerIteration: [Math.ceil(threads / 256), 1, 1],
      pipeline,
      bindGroup,
      work,
      metaAtWork,
      degraded,
      release,
      targetMs: harness.targetMs,
      targetDispatchMs: harness.targetDispatchMs,
      warmups: harness.warmups,
      maxIterations: harness.maxIterations,
    });
    // Defense in depth: the suite only releases after sampling finishes, but a
    // direct caller that releases early gets a labeled error instead of a raw
    // WebGPU validation error from a bind group holding destroyed resources.
    if (prepared.kind === 'kernel') {
      const encode = prepared.harness.encode;
      prepared.harness.encode = (pass, iterations) => {
        if (released) throw new Error(`Benchmark "${spec.id}" was sampled after release().`);
        encode(pass, iterations);
      };
    }
    return prepared;
  } catch (error) {
    release();
    throw error;
  }
}

export function prepareTextureInterpBuiltin(ctx: GpuContext, harness?: FlopsHarnessConfig): Promise<PreparedBenchmark> {
  return prepareTextureInterp(
    ctx,
    {
      id: 'texture-interp-builtin',
      wgsl: textureInterpBuiltinWgsl,
      useSampler: true,
      emulated: { wgsl: textureInterpBuiltinEmulatedWgsl, degradation: FLOAT32_FILTER_DEGRADATION },
    },
    harness,
  );
}

export function prepareTextureInterpManual(ctx: GpuContext, harness?: FlopsHarnessConfig): Promise<PreparedBenchmark> {
  return prepareTextureInterp(
    ctx,
    { id: 'texture-interp-manual', wgsl: textureInterpManualWgsl, useSampler: false },
    harness,
  );
}
