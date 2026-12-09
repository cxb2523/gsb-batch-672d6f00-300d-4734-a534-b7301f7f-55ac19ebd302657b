import globalRegistry from "./globalRegistry.js";
import type LoadersRegistry from "./LoadersRegistry.js";
import type WebGLTextureLoader from "./WebGLTextureLoader.js";

export default class LoaderResolver {
  loaders: WebGLTextureLoader<unknown>[];
  private _disposed = false;

  constructor(gl: WebGLRenderingContext, registry: LoadersRegistry = globalRegistry) {
    this.loaders = registry.get().map((L) => new L(gl));
  }

  dispose(): void {
    // Idempotent: each loader this resolver created is disposed exactly once.
    if (this._disposed) return;
    this._disposed = true;
    for (const l of this.loaders) l.dispose();
  }

  resolve<T>(input: T): WebGLTextureLoader<T> | undefined {
    return this.loaders.find((loader) => loader.canLoad(input)) as
      | WebGLTextureLoader<T>
      | undefined;
  }
}
