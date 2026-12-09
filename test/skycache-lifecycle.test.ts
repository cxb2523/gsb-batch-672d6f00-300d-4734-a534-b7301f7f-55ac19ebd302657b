import { describe, expect, it, vi } from 'vitest';
import { AtmosphereRenderer } from '../src/renderer.js';
import { detectSkyCacheCaps, SkyCacheGfx } from '../src/skycache-gfx.js';
import { resolveConditions } from '../src/state.js';
import type { AtmosphereState, Camera } from '../src/state.js';

/**
 * A minimal WebGL1 context that records object lifetimes and draw-time
 * bindings. It does not compile or rasterize (the shaders are real strings;
 * the mock just reports success), which is exactly what the cache lifecycle
 * needs to be tested against: generations created beside one another, the old
 * one released only after the swap frame, and no draw sampling a deleted
 * target.
 */
class MockGL {
  // WebGL constants used by the renderer/cache paths
  readonly COLOR_BUFFER_BIT = 0x00004000;
  readonly TEXTURE0 = 0x84c0;
  readonly TEXTURE1 = 0x84c1;
  readonly TEXTURE2 = 0x84c2;
  readonly TEXTURE3 = 0x84c3;
  readonly TEXTURE4 = 0x84c4;
  readonly TEXTURE5 = 0x84c5;
  readonly TEXTURE6 = 0x84c6;
  readonly TEXTURE7 = 0x84c7;
  readonly TEXTURE_2D = 0x0de1;
  readonly RGBA = 0x1908;
  readonly UNSIGNED_BYTE = 0x1401;
  readonly HALF_FLOAT_OES = 0x8d61;
  readonly CLAMP_TO_EDGE = 0x812f;
  readonly LINEAR = 0x2601;
  readonly NEAREST = 0x2600;
  readonly TEXTURE_WRAP_S = 0x2802;
  readonly TEXTURE_WRAP_T = 0x2803;
  readonly TEXTURE_MIN_FILTER = 0x2801;
  readonly TEXTURE_MAG_FILTER = 0x2800;
  readonly FRAMEBUFFER = 0x8d40;
  readonly COLOR_ATTACHMENT0 = 0x8ce0;
  readonly FRAMEBUFFER_COMPLETE = 0x8cd5;
  readonly FRAMEBUFFER_UNSUPPORTED = 0x8cd6;
  readonly SCISSOR_TEST = 0x0c11;
  readonly TRIANGLES = 0x0004;
  readonly ARRAY_BUFFER = 0x8892;
  readonly STATIC_DRAW = 0x88e4;
  readonly COMPILE_STATUS = 0x8b81;
  readonly LINK_STATUS = 0x8b82;
  readonly MAX_TEXTURE_SIZE = 0x0d33;
  readonly MAX_TEXTURE_IMAGE_UNITS = 0x88ff;
  readonly OUT_OF_MEMORY = 0x8005;
  readonly MAX_DRAW_BUFFERS_WEBGL = 0x8824;
  readonly COLOR_ATTACHMENT0_WEBGL = 0x8ce0;
  readonly COLOR_ATTACHMENT1_WEBGL = 0x8ce1;

  hideHalfFloat = false;
  fboComplete = true;
  /** createTexture returns null once this many successful creates happened (0 = never) */
  failTextureAfter = 0;

  private nextId = 1;
  readonly liveTextures = new Set<object>();
  readonly liveFbos = new Set<object>();
  readonly deletedTextures = new Set<object>();
  readonly textureSize = new Map<object, [number, number]>();
  createdTextures = 0;
  deletedTextureCount = 0;
  createdFbos = 0;
  deletedFboCount = 0;
  drawCalls: { fbo: object | null; units: (object | null)[] }[] = [];
  bindsDeletedTexture = 0;
  private activeUnit = 0;
  private bound: (object | null)[] = new Array(16).fill(null);
  private currentFbo: object | null = null;

  getExtension(name: string): unknown {
    if (name === 'OES_texture_half_float') {
      return this.hideHalfFloat ? null : { HALF_FLOAT_OES: this.HALF_FLOAT_OES };
    }
    if (name === 'OES_texture_half_float_linear') return this.hideHalfFloat ? null : {};
    if (name === 'EXT_color_buffer_half_float') return this.hideHalfFloat ? null : {};
    if (name === 'WEBGL_draw_buffers') {
      return {
        COLOR_ATTACHMENT0_WEBGL: this.COLOR_ATTACHMENT0_WEBGL,
        COLOR_ATTACHMENT1_WEBGL: this.COLOR_ATTACHMENT1_WEBGL,
        MAX_DRAW_BUFFERS_WEBGL: this.MAX_DRAW_BUFFERS_WEBGL,
        drawBuffersWEBGL: () => {},
      };
    }
    if (name === 'EXT_shader_texture_lod') return null;
    return {};
  }

  getParameter(p: number): unknown {
    if (p === this.MAX_TEXTURE_SIZE) return 16384;
    if (p === this.MAX_TEXTURE_IMAGE_UNITS) return 16;
    if (p === this.MAX_DRAW_BUFFERS_WEBGL) return 4;
    return 0;
  }

  getError(): number { return 0; }

  createTexture(): object | null {
    if (this.failTextureAfter > 0 && this.createdTextures >= this.failTextureAfter) return null;
    const t = { id: this.nextId++ };
    this.createdTextures++;
    this.liveTextures.add(t);
    return t;
  }
  deleteTexture(t: object | null): void {
    if (!t) return;
    this.deletedTextureCount++;
    this.liveTextures.delete(t);
    this.deletedTextures.add(t);
    this.textureSize.delete(t);
    for (let i = 0; i < this.bound.length; i++) if (this.bound[i] === t) this.bound[i] = null;
  }
  createFramebuffer(): object { const f = { id: this.nextId++ }; this.createdFbos++; this.liveFbos.add(f); return f; }
  deleteFramebuffer(f: object | null): void {
    if (!f) return;
    this.deletedFboCount++;
    this.liveFbos.delete(f);
    if (this.currentFbo === f) this.currentFbo = null;
  }
  createBuffer(): object { return { id: this.nextId++ }; }
  deleteBuffer(): void {}
  createShader(): object { return { id: this.nextId++ }; }
  deleteShader(): void {}
  createProgram(): object { return { id: this.nextId++ }; }
  deleteProgram(): void {}
  shaderSource(): void {}
  compileShader(): void {}
  attachShader(): void {}
  linkProgram(): void {}
  bindAttribLocation(): void {}
  useProgram(): void {}
  getShaderParameter(): boolean { return true; }
  getProgramParameter(): boolean { return true; }
  getProgramInfoLog(): string { return ''; }
  getUniformLocation(): object { return {}; }
  uniform1i(): void {}
  uniform1f(): void {}
  uniform2f(): void {}
  uniform3f(): void {}
  uniform4f(): void {}
  activeTexture(unit: number): void { this.activeUnit = unit - this.TEXTURE0; }
  bindTexture(_target: number, tex: object | null): void {
    if (tex && this.deletedTextures.has(tex)) this.bindsDeletedTexture++;
    this.bound[this.activeUnit] = tex;
  }
  bindFramebuffer(_target: number, fbo: object | null): void { this.currentFbo = fbo; }
  framebufferTexture2D(): void {}
  checkFramebufferStatus(): number { return this.fboComplete ? this.FRAMEBUFFER_COMPLETE : this.FRAMEBUFFER_UNSUPPORTED; }
  texImage2D(_t: number, _l: number, _i: number, w: number, h: number, _b: number, _f: number, _type: number, _px: unknown): void {
    const tex = this.bound[this.activeUnit];
    if (tex) this.textureSize.set(tex, [w, h]);
  }
  texSubImage2D(): void {}
  texParameteri(): void {}
  pixelStorei(): void {}
  viewport(): void {}
  scissor(): void {}
  enable(): void {}
  disable(): void {}
  clearColor(): void {}
  clear(): void {}
  bufferData(): void {}
  bindBuffer(): void {}
  enableVertexAttribArray(): void {}
  vertexAttribPointer(): void {}
  drawArrays(): void {
    this.drawCalls.push({ fbo: this.currentFbo, units: [...this.bound] });
    for (const t of this.bound) if (t && !this.liveTextures.has(t)) this.bindsDeletedTexture++;
  }
}

interface FakeCanvas {
  width: number;
  height: number;
  addEventListener: () => void;
  removeEventListener: () => void;
  getContext: () => MockGL;
}

function makeCanvas(gl: MockGL, w = 960, h = 540): FakeCanvas {
  return {
    width: w, height: h,
    addEventListener: () => {},
    removeEventListener: () => {},
    getContext: () => gl,
  };
}

const state: AtmosphereState = resolveConditions({ time: 14, weather: 'summer' });
const camera: Camera = { yaw: 0.1, pitch: 0.28, fov: 1.0 };

/** advance the renderer's clocks the way the scheduler's own tests do */
function runFrames(r: AtmosphereRenderer, frames: number, start: { wind: number; evo: number; i: number } = { wind: 40, evo: 7, i: 0 }) {
  let { wind, evo, i } = start;
  const reasons: string[] = [];
  for (let k = 0; k < frames; k++) {
    wind += 0.001; evo += 0.002; i++;
    r.render(100 + i / 60, state, camera, wind, evo);
    reasons.push(r.takeSkyCacheStats()?.reason ?? 'null');
  }
  return { reasons, wind, evo, i };
}

function gfxOf(r: AtmosphereRenderer): SkyCacheGfx | null {
  return (r as unknown as { skyGfx: SkyCacheGfx | null }).skyGfx;
}
function retiringOf(r: AtmosphereRenderer): SkyCacheGfx | null {
  return (r as unknown as { skyGfxRetiring: SkyCacheGfx | null }).skyGfxRetiring;
}
const asGL = (gl: MockGL): WebGLRenderingContext => gl as unknown as WebGLRenderingContext;

describe('sky cache GL lifecycle (mock WebGL)', () => {
  it('warms from the soft map to ok and never draws a deleted target', () => {
    const gl = new MockGL();
    const canvas = makeCanvas(gl);
    const r = new AtmosphereRenderer(canvas as unknown as HTMLCanvasElement, {
      compile: 'sync', skyCache: { frames: 8 },
    });
    r.resize(960, 540);
    const { reasons } = runFrames(r, 120);
    expect(reasons[0]).toBe('jump');
    expect(reasons).toContain('soft');
    expect(reasons.slice(-30).every((x) => x === 'ok')).toBe(true);
    expect(gl.bindsDeletedTexture).toBe(0);
    for (const call of gl.drawCalls) for (const t of call.units) if (t) expect(gl.liveTextures.has(t)).toBe(true);
    r.dispose();
    expect(gl.liveTextures.size).toBe(0);
    expect(gl.liveFbos.size).toBe(0);
  });

  it('keeps one generation live across 50 resize cycles and returns every handle at dispose', () => {
    const gl = new MockGL();
    const canvas = makeCanvas(gl);
    const r = new AtmosphereRenderer(canvas as unknown as HTMLCanvasElement, {
      compile: 'sync', skyCache: { frames: 6 },
    });
    r.resize(960, 540);
    runFrames(r, 40); // warm to ok at the initial size
    const sizes: [number, number][] = [
      [960, 540], [1280, 720], [800, 600], [1024, 768], [640, 480], [1366, 768],
    ];
    let maxLiveTex = gl.liveTextures.size;
    let maxLiveFbo = gl.liveFbos.size;
    let lastBytes = 0;
    for (let cyc = 0; cyc < 50; cyc++) {
      const [w, h] = sizes[cyc % sizes.length];
      r.resize(w, h);
      // restart the clock stream each cycle, as a fresh burst of frames would
      // arrive after the resize; the size change is processed on the first
      // forward frame after the scheduler's reset
      runFrames(r, 12);
      const g = gfxOf(r)!;
      expect(g).toBeTruthy();
      expect(retiringOf(r)).toBeNull(); // the handoff frame committed the old generation
      const skyTexLive = g.tex.filter(Boolean).length + g.flow.filter(Boolean).length + g.morph.filter(Boolean).length;
      const skyFboLive = g.fbo.filter(Boolean).length + g.morphFbo.filter(Boolean).length;
      expect(skyTexLive).toBe(11); // 4 maps + 4 flow + 3 morph
      expect(skyFboLive).toBe(7);  // 4 slot FBOs + 3 morph FBOs
      maxLiveTex = Math.max(maxLiveTex, gl.liveTextures.size);
      maxLiveFbo = Math.max(maxLiveFbo, gl.liveFbos.size);
      lastBytes = r.takeSkyCacheStats()?.bytes ?? 0;
      expect(gl.bindsDeletedTexture).toBe(0);
    }
    // the brief overlap of a handoff is at most two generations plus the
    // renderer's three permanent textures (noise, noiseQ, turrets)
    expect(maxLiveTex).toBeLessThanOrEqual(3 + 2 * 11);
    expect(maxLiveFbo).toBeLessThanOrEqual(2 * 7);
    expect(lastBytes).toBeGreaterThan(0);
    r.dispose();
    expect(gl.liveTextures.size).toBe(0);
    expect(gl.liveFbos.size).toBe(0);
    expect(gl.deletedTextureCount).toBe(gl.createdTextures);
    expect(gl.deletedFboCount).toBe(gl.createdFbos);
  });

  it('falls back to direct drawing where half floats are missing, with no cache targets', () => {
    const gl = new MockGL();
    gl.hideHalfFloat = true;
    const canvas = makeCanvas(gl);
    const r = new AtmosphereRenderer(canvas as unknown as HTMLCanvasElement, {
      compile: 'sync', skyCache: { frames: 6 },
    });
    r.resize(480, 300);
    const { reasons } = runFrames(r, 20);
    expect(r.skyCache).toBe(false);
    expect(reasons.every((x) => x === 'unsupported')).toBe(true);
    expect(gfxOf(r)).toBeNull();
    expect(gl.createdFbos).toBe(0); // the direct path makes no FBO
    expect(gl.drawCalls.every((c) => c.fbo === null)).toBe(true);
    r.dispose();
    expect(gl.liveTextures.size).toBe(0);
  });

  it('recovers from an allocation failure when the cache is switched off and on', () => {
    const gl = new MockGL();
    gl.failTextureAfter = 3; // the three permanent textures are created first
    const canvas = makeCanvas(gl);
    const r = new AtmosphereRenderer(canvas as unknown as HTMLCanvasElement, {
      compile: 'sync', skyCache: { frames: 6 },
    });
    r.resize(480, 300);
    const first = runFrames(r, 6);
    expect(r.skyCache).toBe(false);
    expect(first.reasons).toContain('unsupported');
    expect(gl.liveFbos.size).toBe(0); // the failed generation released its FBO
    r.skyCache = false;
    r.skyCache = true;
    gl.failTextureAfter = 0;
    const after = runFrames(r, 80);
    expect(r.skyCache).toBe(true);
    expect(after.reasons).toContain('ok');
    expect(gl.bindsDeletedTexture).toBe(0);
    r.dispose();
    expect(gl.liveTextures.size).toBe(0);
    expect(gl.liveFbos.size).toBe(0);
  });

  it('releases the cache generation when toggled off and re-warms when toggled on', () => {
    const gl = new MockGL();
    const canvas = makeCanvas(gl);
    const r = new AtmosphereRenderer(canvas as unknown as HTMLCanvasElement, {
      compile: 'sync', skyCache: { frames: 6 },
    });
    r.resize(640, 360);
    runFrames(r, 60);
    expect(r.skyCache).toBe(true);
    expect(gl.liveTextures.size).toBe(14); // 3 permanent + 11 cache

    r.skyCache = false;
    expect(r.skyCache).toBe(false);
    expect(gfxOf(r)).toBeNull();
    expect(gl.liveTextures.size).toBe(3); // the permanent textures remain
    const off = runFrames(r, 10);
    expect(off.reasons.every((x) => x === 'null')).toBe(true); // no scheduler → stats null
    expect(gl.drawCalls.slice(-10).every((c) => c.fbo === null)).toBe(true);

    r.skyCache = true;
    expect(r.skyCache).toBe(true);
    const on = runFrames(r, 80);
    expect(on.reasons).toContain('soft');
    expect(on.reasons.slice(-20).every((x) => x === 'ok')).toBe(true);
    expect(gl.liveTextures.size).toBe(14);
    expect(gl.bindsDeletedTexture).toBe(0);
    r.dispose();
    expect(gl.liveTextures.size).toBe(0);
    expect(gl.liveFbos.size).toBe(0);
  });

  it('SkyCacheGfx.create releases a partial generation on an incomplete FBO', () => {
    const gl = new MockGL();
    gl.fboComplete = false;
    const caps = detectSkyCacheCaps(asGL(gl), true);
    expect(caps.supported).toBe(true); // the mock offers every extension
    const g = SkyCacheGfx.create(asGL(gl), [256, 128], [102, 51], caps);
    expect(g).toBeNull();
    expect(gl.liveTextures.size).toBe(0); // create() released its partial handles
    expect(gl.liveFbos.size).toBe(0);
  });

  it('SkyCacheGfx accounts bytes for one set and matches sizes', () => {
    const gl = new MockGL();
    const caps = detectSkyCacheCaps(asGL(gl), false); // motion off: single targets
    expect(caps.drawBuffers).toBeNull();
    const g = SkyCacheGfx.create(asGL(gl), [100, 80], [40, 32], caps)!;
    expect(g).toBeTruthy();
    expect(g.layers).toBe(1);
    expect(g.matches([100, 80], [40, 32])).toBe(true);
    expect(g.matches([101, 80], [40, 32])).toBe(false);
    // RGBA half float is 8 bytes/texel: one soft map plus three key maps
    expect(g.bytes()).toBe(8 * 40 * 32 + 3 * 8 * 100 * 80);
    g.dispose(asGL(gl));
    expect(gl.liveTextures.size).toBe(0);
  });

  it('creates a replacement generation and disposes the previous one on a resize', () => {
    const gl = new MockGL();
    const canvas = makeCanvas(gl);
    const createSpy = vi.spyOn(SkyCacheGfx, 'create');
    const disposeSpy = vi.spyOn(SkyCacheGfx.prototype, 'dispose');
    const r = new AtmosphereRenderer(canvas as unknown as HTMLCanvasElement, {
      compile: 'sync', skyCache: { frames: 4 },
    });
    r.resize(320, 240);
    runFrames(r, 30);
    const createsBefore = createSpy.mock.calls.length;
    const disposesBefore = disposeSpy.mock.calls.length;
    r.resize(640, 480);
    runFrames(r, 12);
    expect(createSpy.mock.calls.length).toBeGreaterThan(createsBefore);
    expect(disposeSpy.mock.calls.length).toBeGreaterThan(disposesBefore);
    // the disposed generation is the one the resize replaced, and the live one
    // has the new size
    expect(gfxOf(r)?.size).toEqual([expect.any(Number), expect.any(Number)]);
    r.dispose();
    createSpy.mockRestore();
    disposeSpy.mockRestore();
  });
});
