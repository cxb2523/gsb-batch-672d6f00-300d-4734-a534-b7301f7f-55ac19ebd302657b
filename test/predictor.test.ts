import type { ModelWeights } from '../src/weights'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CpuModel } from '../src/cpu'
import { createPredictor } from '../src/index'
import { GpuModel } from '../src/runtime'
import { TOP_WORDS } from '../src/shader'
import { parseWeights } from '../src/weights'

const file = readFileSync(new URL('../weights/model.bin', import.meta.url))
const weightsBuffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)
const weights = parseWeights(weightsBuffer)

/**
 * A GPU device that records what happens to it, for tests without a GPU.
 * With `hangMaps`, `mapAsync` stays pending until the buffer is destroyed,
 * as a busy or stuck GPU would.
 */
function mockDevice({ hangMaps = false }: { hangMaps?: boolean } = {}) {
  class MockBuffer {
    destroyed = false
    private readonly data: ArrayBuffer
    private rejectMap: ((reason: unknown) => void) | undefined

    constructor(readonly size: number) {
      this.data = new ArrayBuffer(size)
    }

    getMappedRange(offset = 0, size = this.size - offset): ArrayBuffer {
      return this.data.slice(offset, offset + size)
    }

    unmap(): void {}

    mapAsync(): Promise<void> {
      if (!hangMaps)
        return Promise.resolve()
      return new Promise((_, reject) => {
        this.rejectMap = reject
      })
    }

    destroy(): void {
      this.destroyed = true
      this.rejectMap?.(new DOMException('The buffer was destroyed', 'AbortError'))
    }
  }

  const buffers: MockBuffer[] = []
  const device = {
    destroyed: false,
    buffers,
    createBuffer({ size }: { size: number }): MockBuffer {
      const buffer = new MockBuffer(size)
      buffers.push(buffer)
      return buffer
    },
    createShaderModule: () => ({}),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        dispatchWorkgroups: () => {},
        end: () => {},
      }),
      copyBufferToBuffer: () => {},
      finish: () => ({}),
    }),
    queue: {
      writeBuffer: () => {},
      submit: () => {},
    },
    destroy(): void {
      device.destroyed = true
    },
  }
  return device
}

function asDevice(device: ReturnType<typeof mockDevice>): GPUDevice {
  return device as unknown as GPUDevice
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('latest query wins', () => {
  it('keeps only the result of the last query of a burst', async () => {
    const predictor = await createPredictor({ weights: weightsBuffer })
    const stale = predictor.predict('mov')
    const fresh = predictor.predict('movie')
    await expect(stale).rejects.toHaveProperty('name', 'AbortError')
    expect((await fresh).map(prediction => prediction.word)).toEqual(expect.arrayContaining(['cinema', 'film', 'video']))
    predictor.dispose()
  })

  it('replaces a queued call on the GPU path too', async () => {
    const predictor = await createPredictor({ weights: weightsBuffer, device: asDevice(mockDevice()) })
    const stale = predictor.predict('mov')
    const fresh = predictor.predict('movie')
    await expect(stale).rejects.toHaveProperty('name', 'AbortError')
    await expect(fresh).resolves.toBeInstanceOf(Array)
    predictor.dispose()
  })
})

describe('cancellation', () => {
  it('rejects a call whose signal is already aborted', async () => {
    const predictor = await createPredictor({ weights: weightsBuffer })
    const controller = new AbortController()
    controller.abort()
    await expect(predictor.predict('movie', { signal: controller.signal })).rejects.toHaveProperty('name', 'AbortError')
    predictor.dispose()
  })

  it('produces no result and does not block later queries', async () => {
    const predictor = await createPredictor({ weights: weightsBuffer })
    const controller = new AbortController()
    const cancelled = predictor.predict('cinema', { signal: controller.signal })
    controller.abort()
    await expect(cancelled).rejects.toHaveProperty('name', 'AbortError')
    expect((await predictor.predict('movie')).map(prediction => prediction.word)).toEqual(expect.arrayContaining(['cinema', 'film', 'video']))
    predictor.dispose()
  })

  it('reaches the caller at once, even while the GPU call is still running', async () => {
    const predictor = await createPredictor({ weights: weightsBuffer, device: asDevice(mockDevice({ hangMaps: true })) })
    const controller = new AbortController()
    const pending = predictor.predict('movie', { signal: controller.signal })
    // Give the call time to reach the GPU read, which never finishes
    await new Promise(resolve => setTimeout(resolve, 20))
    controller.abort()
    await expect(pending).rejects.toHaveProperty('name', 'AbortError')
    predictor.dispose()
  })
})

describe('dispose', () => {
  it('fails new calls clearly instead of hanging', async () => {
    const predictor = await createPredictor({ weights: weightsBuffer })
    predictor.dispose()
    await expect(predictor.predict('movie')).rejects.toThrow('disposed')
    predictor.dispose()
  })

  it('fails calls that still wait in the queue', async () => {
    const predictor = await createPredictor({ weights: weightsBuffer })
    const first = predictor.predict('mov')
    const second = predictor.predict('movie')
    predictor.dispose()
    await expect(first).rejects.toThrow()
    await expect(second).rejects.toThrow()
  })

  it('destroys the buffers and a device it requested itself', async () => {
    const device = mockDevice()
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: async () => ({ requestDevice: async () => device }),
      },
    })
    const predictor = await createPredictor({ weights: weightsBuffer, backend: 'webgpu' })
    expect(predictor.backend).toBe('webgpu')
    predictor.dispose()
    expect(device.destroyed).toBe(true)
    expect(device.buffers.every(buffer => buffer.destroyed)).toBe(true)
  })

  it('destroys the buffers but not a device of the host', async () => {
    const device = mockDevice()
    const predictor = await createPredictor({ weights: weightsBuffer, device: asDevice(device) })
    predictor.dispose()
    expect(device.destroyed).toBe(false)
    expect(device.buffers.every(buffer => buffer.destroyed)).toBe(true)
  })
})

describe('model lifecycle', () => {
  it('gpu model fails after destroy and destroys its buffers', async () => {
    const device = mockDevice()
    const model = new GpuModel(asDevice(device), weights)
    const scored = await model.run([{ words: ['movie'], from: 'movie' }])
    expect(scored).toHaveLength(TOP_WORDS)
    model.destroy()
    expect(device.buffers.every(buffer => buffer.destroyed)).toBe(true)
    await expect(model.run([{ words: ['movie'], from: 'movie' }])).rejects.toThrow('destroyed')
    model.destroy()
  })

  it('cpu model fails after destroy', () => {
    const model = new CpuModel(weights)
    model.destroy()
    expect(() => model.run([{ words: ['movie'], from: 'movie' }])).toThrow('destroyed')
  })
})

describe('latency', () => {
  it('keeps the time of one short query stable across many calls', async () => {
    const predictor = await createPredictor({ weights: weightsBuffer })
    const times: number[] = []
    for (let i = 0; i < 30; i++) {
      const start = performance.now()
      await predictor.predict('movie')
      times.push(performance.now() - start)
    }
    predictor.dispose()
    const mean = (list: number[]): number => list.reduce((sum, value) => sum + value, 0) / list.length
    const first = mean(times.slice(0, 10))
    const last = mean(times.slice(-10))
    // One call stays in the millisecond range and does not grow with the call count
    expect(last).toBeLessThan(first * 5 + 20)
    expect(mean(times)).toBeLessThan(200)
  })

  it('answers a long query and several short queries in a reasonable budget', async () => {
    const predictor = await createPredictor({ weights: weightsBuffer })
    const start = performance.now()
    await predictor.predict('a long description with many different words to find an icon for')
    for (const query of ['home', 'user', 'play', 'edit', 'star'])
      await predictor.predict(query)
    predictor.dispose()
    expect(performance.now() - start).toBeLessThan(5000)
  })
})
