// skycache-gfx.ts — one generation of the sky cache's GPU targets
//
// The scheduler (skycache.ts) is the pure schedule; this owns the GL objects
// the schedule's slots draw into and read from. A change of the maps' size or
// precision does not mutate a generation in place: the renderer builds a new
// `SkyCacheGfx` alongside the one on screen and only swaps to it once the new
// generation has a complete frame, then disposes the old one. So a resize
// never deletes a target a frame is still reading, and the live GPU memory is
// one generation (plus the brief overlap of the handoff frame).
//
// A generation holds the scheduler's four slots (0..2 keyframes, 3 the soft
// map). Each slot is a half-float RGBA target; with motion compensation each
// keyframe/soft slot has a second flow target drawn by the same pass
// (WEBGL_draw_buffers), and each keyframe slot has a quarter-size morph
// target that finds the reshaping from the keyframe before it.

import { SOFT_SLOT } from './skycache.js';

/** the context facts the cache's programs and targets need */
export interface SkyCacheCaps {
  /** OES_texture_half_float (its HALF_FLOAT_OES constant sizes the upload) */
  halfFloat: OES_texture_half_float | null;
  /** OES_texture_half_float_linear: the composite/morph sample with LINEAR */
  halfFloatLinear: OES_texture_half_float_linear | null;
  /** WEBGL_draw_buffers when motion is wanted and available, else null */
  drawBuffers: WEBGL_draw_buffers | null;
  /** false where the cache cannot be built on this context */
  supported: boolean;
  /** why not, for measurement (`takeSkyCacheStats`'s reason chain) */
  reason: string;
}

/**
 * Ask the context for every extension the cache needs. The check is the same
 * one the renderer made at construction: half-float renderable textures and
 * linear filtering, eight texture image units (the composite reads noise plus
 * the two maps, their flow and the morph), and — for the default motion path —
 * at least two draw buffers.
 */
export function detectSkyCacheCaps(gl: WebGLRenderingContext, motion: boolean): SkyCacheCaps {
  const halfFloat = gl.getExtension('OES_texture_half_float') as OES_texture_half_float | null;
  const halfFloatLinear = gl.getExtension('OES_texture_half_float_linear') as OES_texture_half_float_linear | null;
  gl.getExtension('EXT_color_buffer_half_float');
  const drawBuffers = motion
    ? gl.getExtension('WEBGL_draw_buffers') as WEBGL_draw_buffers | null
    : null;
  const units = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number;
  let reason = 'ok';
  if (!halfFloat || !halfFloatLinear) reason = 'half-float';
  else if (units < 8) reason = 'texture-units';
  else if (motion && (!drawBuffers || (gl.getParameter(drawBuffers.MAX_DRAW_BUFFERS_WEBGL) as number) < 2)) {
    reason = 'draw-buffers';
  }
  return { halfFloat, halfFloatLinear, drawBuffers, supported: reason === 'ok', reason };
}

/** one generation's targets; every array index is a scheduler slot */
export class SkyCacheGfx {
  readonly size: [number, number];
  readonly softSize: [number, number];
  /** targets per slot: 1, or 2 (colour + flow) with draw buffers */
  readonly layers: number;
  readonly tex: (WebGLTexture | null)[] = [null, null, null, null];
  readonly fbo: (WebGLFramebuffer | null)[] = [null, null, null, null];
  readonly flow: (WebGLTexture | null)[] = [null, null, null, null];
  readonly morph: (WebGLTexture | null)[] = [null, null, null, null];
  readonly morphFbo: (WebGLFramebuffer | null)[] = [null, null, null, null];

  private constructor(size: [number, number], softSize: [number, number], layers: number) {
    this.size = size;
    this.softSize = softSize;
    this.layers = layers;
  }

  /** whether this generation was made for the plan's map and soft sizes */
  matches(size: [number, number], softSize: [number, number]): boolean {
    return this.size[0] === size[0] && this.size[1] === size[1]
      && this.softSize[0] === softSize[0] && this.softSize[1] === softSize[1];
  }

  /**
   * Allocate a whole generation. Returns null (and has released every handle
   * it made) where a texture/FBO cannot be created or a target is not
   * framebuffer-complete — including an out-of-memory driver refusal. The
   * caller then falls back to drawing every frame directly.
   */
  static create(
    gl: WebGLRenderingContext,
    size: [number, number],
    softSize: [number, number],
    caps: SkyCacheCaps,
  ): SkyCacheGfx | null {
    const g = new SkyCacheGfx(size, softSize, caps.drawBuffers ? 2 : 1);
    const hf = caps.halfFloat ?? gl.getExtension('OES_texture_half_float') as OES_texture_half_float | null;
    if (!hf || !caps.halfFloatLinear) return null;
    const db = caps.drawBuffers;

    const mkTex = (w: number, h: number): WebGLTexture | null => {
      const tex = gl.createTexture();
      if (!tex) return null;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, hf.HALF_FLOAT_OES, null);
      // NPOT: clamped, and no mips — the composite reads it bilinear, and the
      // seam's spare texels stand in for a repeat
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      return tex;
    };

    let ok = true;
    for (let i = 0; i < 4 && ok; i++) {
      const [w, h] = i === SOFT_SLOT ? softSize : size;
      const tex = mkTex(w, h);
      const flow = db ? mkTex(w, h) : null;
      const fbo = gl.createFramebuffer();
      g.tex[i] = tex;
      g.flow[i] = flow;
      g.fbo[i] = fbo;
      if (!tex || !fbo || (db && !flow)) { ok = false; break; }
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (db && flow) {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, db.COLOR_ATTACHMENT1_WEBGL, gl.TEXTURE_2D, flow, 0);
        db.drawBuffersWEBGL([db.COLOR_ATTACHMENT0_WEBGL, db.COLOR_ATTACHMENT1_WEBGL]);
      }
      ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      if (ok && db && i !== SOFT_SLOT) {
        // and its morph (MORPH_FRAG), a quarter the size each way, cleared:
        // until one is found, nothing moves
        const mw = Math.ceil(size[0] / 4), mh = Math.ceil(size[1] / 4);
        const m = mkTex(mw, mh);
        const mf = gl.createFramebuffer();
        g.morph[i] = m;
        g.morphFbo[i] = mf;
        if (!m || !mf) { ok = false; }
        else {
          gl.bindFramebuffer(gl.FRAMEBUFFER, mf);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, m, 0);
          ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
          if (ok) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
        }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    if (!ok || gl.getError() === gl.OUT_OF_MEMORY) {
      g.dispose(gl);
      return null;
    }
    return g;
  }

  /** delete every GL object this generation owns; safe to call once */
  dispose(gl: WebGLRenderingContext): void {
    for (let i = 0; i < 4; i++) {
      if (this.fbo[i]) gl.deleteFramebuffer(this.fbo[i]);
      if (this.tex[i]) gl.deleteTexture(this.tex[i]);
      if (this.flow[i]) gl.deleteTexture(this.flow[i]);
      if (this.morph[i]) gl.deleteTexture(this.morph[i]);
      if (this.morphFbo[i]) gl.deleteFramebuffer(this.morphFbo[i]);
      this.fbo[i] = null;
      this.tex[i] = null;
      this.flow[i] = null;
      this.morph[i] = null;
      this.morphFbo[i] = null;
    }
  }

  /** the generation's video memory in bytes (half-float RGBA, as the scheduler counts) */
  bytes(): number {
    const [W, H] = this.size, [w, h] = this.softSize;
    return 8 * this.layers * w * h
      + 3 * 8 * (W * H * this.layers + (this.layers > 1 ? Math.ceil(W / 4) * Math.ceil(H / 4) : 0));
  }
}
