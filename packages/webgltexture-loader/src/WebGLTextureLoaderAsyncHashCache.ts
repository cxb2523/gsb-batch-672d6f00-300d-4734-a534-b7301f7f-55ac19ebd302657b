import WebGLTextureLoader, { type TextureAndSize } from "./WebGLTextureLoader.js";

const neverEnding: Promise<never> = new Promise(() => {});
const noop = () => {};

export default class WebGLTextureLoaderAsyncHashCache<T> extends WebGLTextureLoader<T> {
  inputHash(_input: T): unknown {
    return "";
  }

  loadNoCache(_input: T): {
    promise: Promise<TextureAndSize>;
    dispose: () => void;
  } {
    return {
      promise: Promise.reject(new Error("loadNoCache is not implemented")),
      dispose: () => {},
    };
  }

  disposes: Map<unknown, () => void> = new Map();
  inputs: Map<unknown, T> = new Map();
  promises: Map<unknown, Promise<TextureAndSize>> = new Map();
  results: Map<unknown, TextureAndSize> = new Map();

  _disposed = false;

  override dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    const { promises, results, inputs, disposes } = this;
    for (const d of disposes.values()) d();
    for (const result of results.values()) this.disposeTexture(result.texture);
    // Abandoned pending loads may still reject later; that rejection must
    // not surface as an unhandled rejection now that waiters are gone.
    for (const p of promises.values()) p.catch(noop);
    promises.clear();
    results.clear();
    inputs.clear();
    disposes.clear();
  }

  disposeTexture(texture: WebGLTexture): void {
    this.gl.deleteTexture(texture);
  }

  override load(input: T): Promise<TextureAndSize> {
    if (this._disposed) {
      return Promise.reject(
        new Error("WebGLTextureLoaderAsyncHashCache: load() called after dispose()"),
      );
    }
    const hash = this.inputHash(input);
    const maybePromise = this.promises.get(hash);
    if (maybePromise) return maybePromise;
    const d = this.loadNoCache(input);
    this.disposes.set(hash, d.dispose);
    const promise = d.promise.then(
      (result) => {
        if (this.promises.get(hash) !== promise) {
          // Canceled, disposed, or superseded by a newer load while in
          // flight: never cache the stale result, and free the texture it
          // carries so created/deleted textures stay balanced.
          this.disposeTexture(result.texture);
          return neverEnding;
        }
        this.disposes.delete(hash);
        this.results.set(hash, result);
        return result;
      },
      (error: unknown) => {
        // A failed load must not leave a dangling cache entry: drop it so a
        // later load() for the same input starts the underlying work again.
        if (this.promises.get(hash) === promise) {
          this.promises.delete(hash);
          this.disposes.delete(hash);
        }
        throw error;
      },
    );
    this.promises.set(hash, promise);
    return promise;
  }

  override get(input: T): TextureAndSize | undefined {
    return this.results.get(this.inputHash(input));
  }

  cancelLoad(input: T): void {
    const hash = this.inputHash(input);
    const promise = this.promises.get(hash);
    this.promises.delete(hash);
    const dispose = this.disposes.get(hash);
    if (dispose) {
      dispose();
      this.disposes.delete(hash);
    }
    // Canceling abandons the load entirely: an already-cached result is
    // released too, so a later load() re-runs the underlying work.
    const result = this.results.get(hash);
    if (result) {
      this.results.delete(hash);
      this.disposeTexture(result.texture);
    }
    // The abandoned load may still reject later; don't let that become an
    // unhandled rejection now that nobody is expected to observe it.
    if (promise) promise.catch(noop);
  }
}
