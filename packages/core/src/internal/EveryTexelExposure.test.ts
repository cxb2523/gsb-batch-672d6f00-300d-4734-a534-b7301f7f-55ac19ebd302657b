import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EveryTexelExposure } from './EveryTexelExposure';

// A device stub whose error scopes pop on demand, so a resize can be held
// between its allocation and its confirmation.
function stubDevice() {
    let pops: Array<Promise<GPUError | null>> = [];
    const device = {
        limits: { maxComputeInvocationsPerWorkgroup: 256, maxComputeWorkgroupSizeX: 256, maxBindGroups: 4 },
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createBuffer: vi.fn((descriptor: { label?: string }) => ({
            label: descriptor.label,
            destroy: vi.fn(),
        })),
        createBindGroup: vi.fn(() => ({})),
        queue: { writeBuffer: vi.fn() },
        pushErrorScope: vi.fn(),
        popErrorScope: vi.fn(() => {
            const next = pops.shift();
            return next ?? Promise.resolve(null);
        }),
    };
    return {
        device: device as unknown as GPUDevice,
        raw: device,
        hold: () => { pops = [new Promise(() => {})]; },
        release: () => { pops = []; },
    };
}

// EveryTexelExposure.create compiles through ComputePass, which caches by
// device; this test only drives resize's allocation/ready lifecycle, so the
// compiled pair is stubbed out.
function instance(device: GPUDevice): EveryTexelExposure {
    const layouts = { group0: {} as GPUBindGroupLayout, group1: {} as GPUBindGroupLayout, pipeline: {} as GPUPipelineLayout };
    const pass = {} as GPUComputePipeline;
    const created = new (EveryTexelExposure as unknown as {
        new (...args: unknown[]): EveryTexelExposure;
    })(device, 'texel', layouts, pass, pass);
    return created;
}

describe('EveryTexelExposure size lifecycle', () => {
    beforeEach(() => {
        vi.stubGlobal('GPUBufferUsage', { UNIFORM: 64, COPY_DST: 8, STORAGE: 128 });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('does not mark a superseded size ready after a newer resize replaced it', async () => {
        const { device, raw, hold, release } = stubDevice();
        const metering = instance(device);
        // The first resize's scopes never resolve; the second replaces it.
        hold();
        const first = metering.resize(640, 360);
        void first.catch(() => {});
        expect(metering.ready).toBe(false);
        release();
        // The newer size's buffers allocate and confirm promptly.
        const second = metering.resize(1280, 720);
        await Promise.all([second, Promise.resolve()]);
        expect(metering.ready).toBe(true);
        // Its buffers are the only ones alive: the superseded pair was freed.
        const created = raw.createBuffer.mock.results.map((result) => result.value as { label: string; destroy: ReturnType<typeof vi.fn> });
        expect(created.map((buffer) => buffer.label)).toEqual([
            'upscale-exposure-every-texel-params', 'upscale-exposure-every-texel-partials',
            'upscale-exposure-every-texel-params', 'upscale-exposure-every-texel-partials',
        ]);
        expect(created[0].destroy).toHaveBeenCalledTimes(1);
        expect(created[1].destroy).toHaveBeenCalledTimes(1);
        expect(created[2].destroy).not.toHaveBeenCalled();
        expect(created[3].destroy).not.toHaveBeenCalled();
    });

    it('keeps a repeated same-size resize idempotent', async () => {
        const { device, raw } = stubDevice();
        const metering = instance(device);
        await metering.resize(320, 180);
        await metering.resize(320, 180);
        expect(metering.ready).toBe(true);
        // Two buffers, created once.
        expect(raw.createBuffer).toHaveBeenCalledTimes(2);
    });
});
