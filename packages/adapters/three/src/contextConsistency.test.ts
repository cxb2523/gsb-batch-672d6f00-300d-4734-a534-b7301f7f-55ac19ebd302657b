import { DEFAULT_FRAMING, DEFAULT_VIEW, degrees, seconds, type Framing } from '@gyroview/core';
import { afterEach, describe, expect, it } from 'vitest';

import { ThreeFrameRenderer } from './ThreeFrameRenderer';
import type { DrawSchedule } from './drawSchedules';
import type { RendererParts } from './rendererParts';
import { readPixels } from './test/readPixels';
import { solidFrame, stripesFrame } from './test/syntheticFrames';
import { MULTI_TRACK, setupAsRecorded } from './test/syntheticStitching';

/**
 * Regression for the picture-state contract of the player: a setting change while paused is
 * painted from the frames standing on screen, and a context taken and given back returns that
 * same picture at the last view and quality without another decode. The loops here repeat the
 * loss/restore cycle and the setting switches the acceptance contract asks for, and count the
 * GL objects a restore creates so a restore path that rebuilds the renderer, its materials or
 * its textures would fail.
 */

const WIDTH = 64;
const HEIGHT = 32;
const CENTRE_COLUMN = WIDTH / 2;
const CENTRE_ROW = HEIGHT / 2;
const BRIGHT = 200;
const DIM = 40;
const GREY = 128;
const EVEN = 24;
const MIXED = 60;
const BLOCK_SIDE = 8;
const RGBA = 4;
/**
The cycles the acceptance stress runs; the last setting must win every time.
*/
const CYCLES = 20;
/**
The programs one renderer opens with: the three pictures and the seam proof.
*/
const PROGRAMS = 4;

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function framingAt(yawDegrees: number): Framing {
  return { ...DEFAULT_FRAMING, view: { ...DEFAULT_VIEW, yaw: degrees(yawDegrees) } };
}

function eventOnce(target: EventTarget, name: string): Promise<void> {
  return new Promise((resolve) => {
    target.addEventListener(
      name,
      () => {
        resolve();
      },
      { once: true },
    );
  });
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * A schedule with the same coalescing contract as the player's AnimationFrameDraws: every
 * request before the frame is flushed replaces the pending draw, and one frame is asked for
 * per coalesced batch. The test flushes the frame itself.
 */
class CoalescingSchedule implements DrawSchedule {
  public frameRequests = 0;
  private pending: (() => void) | undefined;

  public get isPending(): boolean {
    return this.pending !== undefined;
  }

  public request(draw: () => void): void {
    const isHadPending = this.pending !== undefined;
    this.pending = draw;
    if (!isHadPending) this.frameRequests += 1;
  }

  public cancel(): void {
    this.pending = undefined;
  }

  /**
  Clears the frame-request tally after setup drew at once.
  */
  public resetRequests(): void {
    this.frameRequests = 0;
  }

  public flush(): void {
    const draw = this.pending;
    this.pending = undefined;
    draw?.();
  }
}

interface GlCounts {
  /**
  gl.linkProgram calls during a restore.
  */
  links: number;
  /**
  gl.createProgram calls during a restore.
  */
  programs: number;
  /**
  Every gl.createTexture call during a restore, including Three's state textures.
  */
  textures: number;
  /**
  createTexture calls from Three's texture-upload path (the lens frames re-uploading).
  */
  uploadTextures: number;
}

/**
 * Counts the GL objects a restore creates. The wrappers stay on the context for the whole
 * test; per-cycle counters are reset around each loss/restore.
 */
function spyGl(gl: WebGL2RenderingContext): {
  counts: GlCounts;
  reset(): void;
  restore(): void;
} {
  const counts: GlCounts = { links: 0, programs: 0, textures: 0, uploadTextures: 0 };
  const linkProgram = gl.linkProgram.bind(gl);
  const createProgram = gl.createProgram.bind(gl);
  const createTexture = gl.createTexture.bind(gl);
  gl.linkProgram = (program: WebGLProgram): void => {
    counts.links += 1;
    linkProgram(program);
  };
  gl.createProgram = (): WebGLProgram => {
    counts.programs += 1;
    return createProgram();
  };
  gl.createTexture = (): WebGLTexture => {
    counts.textures += 1;
    // Three's WebGLTextures.initTexture creates the GL texture for an uploaded Texture; the
    // four WebGLState empty textures are context scaffolding made while the context is rebuilt.
    if ((new Error('createTexture').stack ?? '').includes('initTexture'))
      counts.uploadTextures += 1;
    return createTexture();
  };
  return {
    counts,
    reset(): void {
      counts.links = 0;
      counts.programs = 0;
      counts.textures = 0;
      counts.uploadTextures = 0;
    },
    restore(): void {
      gl.linkProgram = linkProgram;
      gl.createProgram = createProgram;
      gl.createTexture = createTexture;
    },
  };
}

/**
 * Loses the context, runs `whileLost` after the loss event has been handled, then restores and
 * waits for the restored event (whose renderer listener has already redrawn with DRAW_AT_ONCE).
 */
async function cycleContext(
  canvas: HTMLCanvasElement,
  gl: WebGL2RenderingContext,
  whileLost?: () => void,
): Promise<void> {
  const loser = gl.getExtension('WEBGL_lose_context');
  if (!loser) throw new Error('WEBGL_lose_context is unavailable');
  const lost = eventOnce(canvas, 'webglcontextlost');
  loser.loseContext();
  await lost;
  // Browsers finish handling the loss in a later task; a restore requested from the loss
  // event's own continuation is ignored and `webglcontextrestored` never fires.
  await nextTask();
  whileLost?.();
  const restored = eventOnce(canvas, 'webglcontextrestored');
  loser.restoreContext();
  await restored;
}

describe('context and quality consistency', () => {
  const canvases: HTMLCanvasElement[] = [];
  const renderers: ThreeFrameRenderer[] = [];
  const frames: { close(): void }[] = [];

  function open(drawSchedule?: DrawSchedule): {
    canvas: HTMLCanvasElement;
    renderer: ThreeFrameRenderer;
    gl: WebGL2RenderingContext;
  } {
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    document.body.append(canvas);
    canvases.push(canvas);
    const renderer = ThreeFrameRenderer.create(canvas, setupAsRecorded(MULTI_TRACK), {
      preserveDrawingBuffer: true,
      ...(drawSchedule && { drawSchedule }),
    });
    renderers.push(renderer);
    const gl = canvas.getContext('webgl2');
    if (!gl) throw new Error('no WebGL2 context');
    return { canvas, renderer, gl };
  }

  function presentRedAndBlue(renderer: ThreeFrameRenderer): void {
    const pair = [solidFrame('#ff0000'), solidFrame('#0000ff')];
    frames.push(...pair);
    renderer.present({
      pair: { timestamp: seconds(0), frames: pair },
      mediaTime: seconds(0),
    });
  }

  function presentStripes(renderer: ThreeFrameRenderer): void {
    const pair = [stripesFrame(), solidFrame('#000000')];
    frames.push(...pair);
    renderer.present({
      pair: { timestamp: seconds(0), frames: pair },
      mediaTime: seconds(0),
    });
  }

  function rgbAtCentre(canvas: HTMLCanvasElement): Rgb {
    const pixels = readPixels(canvas);
    // readPixels returns rows bottom-up; CENTRE_ROW is counted from the top.
    const row = HEIGHT - 1 - CENTRE_ROW;
    const offset = (row * WIDTH + CENTRE_COLUMN) * RGBA;
    return { r: pixels[offset] ?? -1, g: pixels[offset + 1] ?? -1, b: pixels[offset + 2] ?? -1 };
  }

  function blockStatsAtCentre(
    canvas: HTMLCanvasElement,
    side: number,
  ): { mean: number; spread: number } {
    const pixels = readPixels(canvas);
    const levels: number[] = [];
    for (let row = CENTRE_ROW - side / 2; row < CENTRE_ROW + side / 2; row += 1) {
      const bufferRow = HEIGHT - 1 - row;
      for (let column = CENTRE_COLUMN - side / 2; column < CENTRE_COLUMN + side / 2; column += 1) {
        const offset = (bufferRow * WIDTH + column) * RGBA;
        levels.push(pixels[offset] ?? 0);
      }
    }
    return {
      mean: levels.reduce((total, level) => total + level, 0) / levels.length,
      spread: Math.max(...levels) - Math.min(...levels),
    };
  }

  afterEach(() => {
    for (const renderer of renderers.splice(0)) renderer.dispose();
    for (const frame of frames.splice(0)) frame.close();
    for (const canvas of canvases.splice(0)) canvas.remove();
  });

  it('paints the last view after every one of twenty loss-restore cycles without rebuilding resources', async () => {
    const { canvas, renderer, gl } = open();
    renderer.setViewMode('normal');
    renderer.setQuality('high');
    presentRedAndBlue(renderer);
    const internals = renderer as unknown as { parts: RendererParts };
    const materialsBefore = Object.values(internals.parts.materials);
    const texturesBefore = [...internals.parts.textures];
    const spy = spyGl(gl);

    for (let cycle = 0; cycle < CYCLES; cycle += 1) {
      const yaw = cycle % 2 === 0 ? 0 : 180;
      spy.reset();
      await cycleContext(canvas, gl, () => {
        // The view changes while the context is gone; the restore must bring this composition.
        renderer.setFraming(framingAt(yaw));
      });
      const centre = rgbAtCentre(canvas);
      if (yaw === 0) {
        expect(centre.r, `cycle ${cycle}: yaw 0 keeps lens 0 red`).toBeGreaterThan(BRIGHT);
        expect(centre.b, `cycle ${cycle}: yaw 0 has no lens 1 blue`).toBeLessThan(DIM);
      } else {
        expect(centre.b, `cycle ${cycle}: yaw 180 keeps lens 1 blue`).toBeGreaterThan(BRIGHT);
        expect(centre.r, `cycle ${cycle}: yaw 180 has no lens 0 red`).toBeLessThan(DIM);
      }
      // The restore re-links exactly the programs the renderer opened with and re-uploads the
      // two standing lens frames through the same texture objects: no renderer, material or
      // texture is rebuilt on our side. Three itself also makes four internal state textures
      // while rebuilding the context, so the total GL texture budget is six per cycle.
      expect(spy.counts.links, `cycle ${cycle} links the four programs once`).toBe(PROGRAMS);
      expect(spy.counts.programs, `cycle ${cycle} creates four program objects`).toBe(PROGRAMS);
      expect(spy.counts.uploadTextures, `cycle ${cycle} re-uploads the two lens textures`).toBe(
        texturesBefore.length,
      );
      expect(
        spy.counts.textures,
        `cycle ${cycle} creates no textures beyond the fixed budget`,
      ).toBe(texturesBefore.length + 4);
      expect(
        internals.parts.renderer.info.programs?.length ?? 0,
        `cycle ${cycle} keeps one program set`,
      ).toBe(PROGRAMS);
    }

    expect(Object.values(internals.parts.materials)).toEqual(materialsBefore);
    expect([...internals.parts.textures]).toEqual(texturesBefore);
    spy.restore();
  });

  it('keeps a solid colour exact at every quality through a loss-restore cycle', async () => {
    const { canvas, renderer, gl } = open();
    renderer.setViewMode('equirectangular');
    const pair = [solidFrame(`rgb(${GREY}, ${GREY}, ${GREY})`), solidFrame('#000000')];
    frames.push(...pair);
    renderer.present({
      pair: { timestamp: seconds(0), frames: pair },
      mediaTime: seconds(0),
    });

    for (const quality of ['fast', 'balanced', 'high'] as const) {
      renderer.setQuality(quality);
      expect(Math.abs(rgbAtCentre(canvas).r - GREY)).toBeLessThanOrEqual(1);
      await cycleContext(canvas, gl);
      const restored = rgbAtCentre(canvas);
      expect(
        Math.abs(restored.r - GREY),
        `${quality} solid stays exact after restore`,
      ).toBeLessThanOrEqual(1);
      expect(restored.g).toBeGreaterThan(GREY - 1);
      expect(restored.b).toBeGreaterThan(GREY - 1);
    }
  });

  it('coalesces rapid quality switches into one scheduled redraw that paints the last quality', () => {
    const schedule = new CoalescingSchedule();
    const { canvas, renderer } = open(schedule);
    renderer.setViewMode('equirectangular');
    presentStripes(renderer);
    // The presented pair drew at once and cancelled the view-mode request held before it.
    schedule.resetRequests();

    renderer.setQuality('fast');
    renderer.setQuality('high');
    expect(schedule.isPending).toBe(true);
    expect(schedule.frameRequests).toBe(1);
    // The held schedule has not painted yet: the canvas still holds the presented balanced frame.
    schedule.flush();
    const high = blockStatsAtCentre(canvas, BLOCK_SIDE);
    expect(Math.abs(high.mean - GREY)).toBeLessThan(EVEN);
    expect(high.spread).toBeLessThan(EVEN);

    renderer.setQuality('fast');
    expect(schedule.frameRequests).toBe(2);
    schedule.flush();
    expect(blockStatsAtCentre(canvas, BLOCK_SIDE).spread).toBeGreaterThan(MIXED);

    // A switch that asks again after the flushed draw schedules exactly one more frame.
    renderer.setQuality('balanced');
    expect(schedule.frameRequests).toBe(3);
    schedule.flush();
    const balanced = blockStatsAtCentre(canvas, BLOCK_SIDE);
    expect(Math.abs(balanced.mean - GREY)).toBeLessThan(EVEN);
    expect(balanced.spread).toBeLessThan(EVEN);
  });

  it('replaces a draw the lost context consumed with exactly one fresh request after restore', async () => {
    const schedule = new CoalescingSchedule();
    const { canvas, renderer, gl } = open(schedule);
    renderer.setViewMode('normal');
    presentRedAndBlue(renderer);

    // A view change waits for the schedule; the old composition is still on screen.
    renderer.setFraming(framingAt(180));
    expect(schedule.isPending).toBe(true);
    expect(rgbAtCentre(canvas).r).toBeGreaterThan(BRIGHT);

    const loser = gl.getExtension('WEBGL_lose_context');
    if (!loser) throw new Error('WEBGL_lose_context is unavailable');
    const lost = eventOnce(canvas, 'webglcontextlost');
    loser.loseContext();
    await lost;
    await nextTask();
    // The coalesced frame fires while the context is gone: the renderer's draw is a no-op there
    // and the schedule has consumed its request.
    schedule.flush();
    expect(schedule.isPending).toBe(false);

    // Another change while lost asks for a draw; the restore handler asks for one too, and the
    // coalescing schedule keeps a single pending request.
    renderer.setQuality('balanced');
    const restored = eventOnce(canvas, 'webglcontextrestored');
    loser.restoreContext();
    await restored;
    expect(schedule.isPending).toBe(true);

    schedule.flush();
    const centre = rgbAtCentre(canvas);
    expect(centre.b).toBeGreaterThan(BRIGHT);
    expect(centre.r).toBeLessThan(DIM);

    // Disposal cancels the schedule's held draw, so no request outlives the renderer.
    renderer.setFraming(framingAt(0));
    expect(schedule.isPending).toBe(true);
    renderer.dispose();
    renderers.splice(renderers.indexOf(renderer), 1);
    expect(schedule.isPending).toBe(false);
  });
});
