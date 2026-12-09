import { expect, test, vi } from 'vitest';
import { KernelSampler } from './benchmarkRunner.ts';

// GpuTimer references the WebGPU usage flags at construction; node has no
// WebGPU globals, so provide just the flags the timer reads.
const GPUBufferUsageStub = {
  QUERY_RESOLVE: 0x200,
  COPY_SRC: 0x4,
  COPY_DST: 0x8,
  MAP_READ: 0x1,
};
vi.stubGlobal('GPUBufferUsage', GPUBufferUsageStub);

/**
 * Metal caps a device at 32 timestamp query sets. Every sampler on one
 * device must share a single GpuTimer (and so one query set), otherwise
 * repeatedly preparing/sampling/releasing benchmarks would exhaust the
 * budget and start silently dropping submits. These tests pin that sharing
 * contract against a mocked device — no GPU needed.
 */
function mockDeviceWithTimestamps() {
  const querySets: { destroy: ReturnType<typeof vi.fn> }[] = [];
  const createQuerySet = vi.fn(() => {
    const set = { destroy: vi.fn() };
    querySets.push(set);
    return set;
  });
  const createBuffer = vi.fn(() => ({
    destroy: vi.fn(),
    mapAsync: vi.fn(async () => {}),
    getMappedRange: vi.fn(() => new BigInt64Array([0n, 1_000_000n]).buffer),
    unmap: vi.fn(),
  }));
  const device = {
    createQuerySet,
    createBuffer,
    createCommandEncoder: vi.fn(() => ({
      beginComputePass: vi.fn(() => ({
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        dispatchWorkgroups: vi.fn(),
        end: vi.fn(),
      })),
      resolveQuerySet: vi.fn(),
      copyBufferToBuffer: vi.fn(),
      finish: vi.fn(() => ({})),
    })),
    queue: {
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(async () => {}),
    },
  };
  return { device: device as unknown as GPUDevice, querySets, createQuerySet };
}

function makeSampler(device: GPUDevice) {
  return new KernelSampler({
    device,
    encode() {},
    useTimestamps: true,
    targetMs: 20,
    warmups: 0,
    maxIterations: 10,
  });
}

test('many samplers on one timestamp-capable device share a single query set', () => {
  const { device, querySets, createQuerySet } = mockDeviceWithTimestamps();
  const samplers = Array.from({ length: 40 }, () => makeSampler(device));
  try {
    expect(createQuerySet).toHaveBeenCalledTimes(1);
    expect(querySets).toHaveLength(1);
    // destroy() intentionally frees nothing: the timer outlives any one sampler.
    for (const sampler of samplers) sampler.destroy();
    expect(querySets[0]?.destroy).not.toHaveBeenCalled();
  } finally {
    for (const sampler of samplers) sampler.destroy();
  }
});

test('distinct devices each get their own timer rather than borrowing across devices', () => {
  const first = mockDeviceWithTimestamps();
  const second = mockDeviceWithTimestamps();
  const a = makeSampler(first.device);
  const b = makeSampler(second.device);
  try {
    expect(first.querySets).toHaveLength(1);
    expect(second.querySets).toHaveLength(1);
    expect(first.querySets[0]).not.toBe(second.querySets[0]);
  } finally {
    a.destroy();
    b.destroy();
  }
});

test('a device without timestamp support never allocates query sets', () => {
  const createQuerySet = vi.fn();
  const device = { createQuerySet, createBuffer: vi.fn() } as unknown as GPUDevice;
  const sampler = new KernelSampler({
    device,
    encode() {},
    useTimestamps: false,
  });
  try {
    expect(sampler.timingMethod).toBe('cpu-wallclock');
    expect(createQuerySet).not.toHaveBeenCalled();
  } finally {
    sampler.destroy();
  }
});
