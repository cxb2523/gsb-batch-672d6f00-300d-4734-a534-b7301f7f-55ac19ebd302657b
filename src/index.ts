import type { Prediction } from './types'
import type { ModelWeights } from './weights'
import { CpuModel } from './cpu'
import { decodePredictions, queryUnits } from './decode'
import { splitQuery } from './features'
import { GpuModel } from './runtime'
import { parseWeights } from './weights'

export type { Prediction, PredictionKind } from './types'

/** Where the model runs */
export type Backend = 'webgpu' | 'cpu'

export interface PredictorOptions {
  /**
   * The weight file, or a URL to fetch it from.
   * The default is the file that ships with the package.
   */
  weights?: ArrayBuffer | URL | string
  /**
   * Where the model runs. Both backends give the same predictions, apart from float rounding.
   *
   * - `cpu`: on the CPU, in plain JavaScript. One query is a small job, so this is fast enough.
   * - `webgpu`: on WebGPU. `createPredictor` rejects if there is no usable GPU.
   *
   * @default 'cpu', or 'webgpu' if `device` is set
   */
  backend?: Backend
  /** A device for the WebGPU backend. Without one, that backend asks `navigator.gpu`. */
  device?: GPUDevice
}

export interface PredictOptions {
  /**
   * Most predictions to return.
   * @default 12
   */
  limit?: number
  /**
   * Lowest score that counts as a prediction, from 0 to 1.
   * @default 0.3
   */
  minScore?: number
  /** Abort a call whose result is no longer needed, for example after the next key press */
  signal?: AbortSignal
}

export interface Predictor {
  /** Predict words of the built-in word list that relate to the query, best first */
  predict: (query: string, options?: PredictOptions) => Promise<Prediction[]>
  /** The built-in word list. Every prediction is one of these words. */
  readonly vocabulary: readonly string[]
  /** Where this predictor runs the model */
  readonly backend: Backend
  /**
   * Free the GPU buffers, and the device too if this predictor requested it.
   * Waiting calls fail, and the predictor cannot be used after this.
   */
  dispose: () => void
}

/** Tell if this environment has WebGPU. Only the `webgpu` backend needs it. */
export function isSupported(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator
}

async function requestDevice(): Promise<GPUDevice> {
  if (!isSupported())
    throw new Error('WebGPU is not available in this environment')
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter)
    throw new Error('WebGPU found no usable GPU adapter')
  return adapter.requestDevice()
}

async function loadWeights(source: PredictorOptions['weights']): Promise<ModelWeights> {
  if (source instanceof ArrayBuffer)
    return parseWeights(source)
  const response = await fetch(source ?? new URL('./model.bin', import.meta.url))
  if (!response.ok)
    throw new Error(`Download of the weight file failed with HTTP ${response.status}`)
  return parseWeights(await response.arrayBuffer())
}

/** Find the device of the WebGPU backend, or nothing if the model runs on the CPU */
async function resolveDevice({ device, backend = device ? 'webgpu' : 'cpu' }: PredictorOptions): Promise<GPUDevice | undefined> {
  if (backend === 'cpu')
    return undefined
  return device ?? requestDevice()
}

/** The error of a call that a newer query replaced before it could run */
function supersededError(): DOMException {
  return new DOMException('A newer query replaced this one', 'AbortError')
}

/** The error of a call on a predictor that is disposed */
function disposedError(): Error {
  return new Error('The predictor is disposed')
}

/**
 * Wait for `promise`, but reject with the reason of `signal` as soon as it aborts.
 * A caller whose query is cancelled hears about it at once, even while the call
 * still waits for the queries before it.
 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal)
    return promise
  if (signal.aborted)
    return Promise.reject(signal.reason as unknown)
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason as unknown)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Load the model.
 * This downloads the weight file. On WebGPU, it also compiles the shaders and uploads the weights.
 */
export async function createPredictor(options: PredictorOptions = {}): Promise<Predictor> {
  const [device, weights] = await Promise.all([
    resolveDevice(options),
    loadWeights(options.weights),
  ])
  const model = device
    ? new GpuModel(device, weights)
    : new CpuModel(weights)
  // The predictor destroys the device on dispose only if it requested the device itself
  const ownsDevice = device !== undefined && options.device === undefined
  let disposed = false
  // Calls share the model and its buffers, so each call waits for the one before it.
  // A call that a newer query replaces never runs: only the last query produces a result,
  // and the wait of a new query does not grow with the number of replaced queries.
  let queue: Promise<unknown> = Promise.resolve()
  let calls = 0

  async function predict(query: string, { limit = 12, minScore = 0.3, signal }: PredictOptions = {}): Promise<Prediction[]> {
    if (disposed)
      throw disposedError()
    signal?.throwIfAborted()
    const units = queryUnits(splitQuery(query))
    const ticket = ++calls
    if (units.length === 0)
      return []
    const turn = queue.then(() => {
      if (disposed)
        throw disposedError()
      signal?.throwIfAborted()
      if (ticket !== calls)
        throw supersededError()
      return model.run(units)
    })
    queue = turn.catch(() => {})
    const scored = await raceAbort(turn, signal)
    if (disposed)
      throw disposedError()
    signal?.throwIfAborted()
    return decodePredictions(units, scored, limit, minScore)
  }

  return {
    predict,
    vocabulary: weights.vocabulary,
    backend: device
      ? 'webgpu'
      : 'cpu',
    dispose: () => {
      if (disposed)
        return
      disposed = true
      model.destroy()
      if (ownsDevice)
        device.destroy()
    },
  }
}

let shared: Promise<Predictor> | undefined

/**
 * Predict related words with a shared predictor that loads on the first call.
 * It runs on the CPU. Use `createPredictor` for WebGPU.
 */
export async function predict(query: string, options?: PredictOptions): Promise<Prediction[]> {
  shared ??= createPredictor()
  shared.catch(() => {
    shared = undefined
  })
  return (await shared).predict(query, options)
}
