import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Atmosphere } from '../src/atmosphere.js';

// The Atmosphere's lifecycle round the renderer, with a fake that records
// the cache toggle and the resize-driven repaint the real renderer's
// generation handoff relies on.

const { made, FakeRenderer } = vi.hoisted(() => {
  const made: InstanceType<typeof FakeRenderer>[] = [];
  class FakeRenderer {
    available = true;
    ready = true;
    colorSpace = 'srgb';
    cloudScale = 1;
    rays = 0;
    cumulonimbus = 'auto';
    linked = true;
    readonly canvas: HTMLCanvasElement;
    readonly opts: { skyCache?: unknown };
    render = vi.fn();
    prepare = vi.fn();
    dispose = vi.fn();
    isSettled = vi.fn(() => this.available && this.linked);
    takeGpuTimes = (): { ms: number; pixels: number }[] => [];
    private _skyCache: boolean;
    readonly skyCacheSet: boolean[] = [];
    constructor(canvas: HTMLCanvasElement, opts: { skyCache?: unknown }) {
      this.canvas = canvas;
      this.opts = opts;
      this._skyCache = !!opts.skyCache;
      made.push(this);
    }
    resize(w: number, h: number): void { this.canvas.width = w; this.canvas.height = h; }
    get skyCache(): boolean { return this._skyCache; }
    set skyCache(on: boolean) { this._skyCache = on; this.skyCacheSet.push(on); }
  }
  return { made, FakeRenderer };
});

vi.mock('../src/renderer.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/renderer.js')>(),
  AtmosphereRenderer: FakeRenderer,
}));

const sized = (w = 640, h = 360) =>
  ({ width: 0, height: 0, clientWidth: w, clientHeight: h }) as HTMLCanvasElement;

beforeEach(() => {
  made.length = 0;
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});

afterEach(() => vi.unstubAllGlobals());

describe('Atmosphere sky-cache lifecycle wiring', () => {
  it('repaints immediately on a resize while the loop runs and the cache is in effect', () => {
    const canvas = sized();
    const sky = new Atmosphere(canvas, { skyCache: true });
    const r = made[0];
    sky.jump(); // one still frame through the running-loop object
    expect(r.render).toHaveBeenCalledTimes(1);

    (canvas as unknown as { clientWidth: number }).clientWidth = 800;
    sky.resize();

    // the resized backing store is applied and the cleared buffer is repainted
    // in the same resize call instead of waiting for the fps-capped tick
    expect(canvas.width).toBe(440); // 800 * the default 0.55 resolution scale
    expect(r.render).toHaveBeenCalledTimes(2);
    expect(sky.skyCache).toBe(true);
  });

  it('leaves the running loop to its next tick when the cache is off', () => {
    const canvas = sized();
    const sky = new Atmosphere(canvas, {});
    const r = made[0];
    sky.jump();
    expect(r.render).toHaveBeenCalledTimes(1);

    (canvas as unknown as { clientWidth: number }).clientWidth = 800;
    sky.resize();
    expect(r.render).toHaveBeenCalledTimes(1);
  });

  it('delegates the runtime skyCache toggle to the renderer and re-prepares', () => {
    const sky = new Atmosphere(sized(), { skyCache: { frames: 6 } });
    const r = made[0];
    expect(sky.skyCache).toBe(true);

    sky.skyCache = false;
    expect(r.skyCacheSet).toEqual([false]);
    expect(r.prepare).toHaveBeenCalled();
    expect(sky.skyCache).toBe(false);

    sky.skyCache = true;
    expect(r.skyCacheSet).toEqual([false, true]);
    expect(sky.skyCache).toBe(true);
  });
});
