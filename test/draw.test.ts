import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend, ClipRect, Matrix, TextureSource } from "../src/backend.js";
import { Draw } from "../src/draw.js";
import { mask, nineSlice, polygon, polyline, ring, roundRect, tiled, toRGBA } from "../src/index.js";

interface Quad {
  m: Matrix;
  src: TextureSource | null;
  uv: readonly number[];
  color: number;
  flash: number;
  smooth: boolean;
}

function recorder() {
  const quads: Quad[] = [];
  const blends: string[] = [];
  const clips: (ClipRect | null)[] = [];
  const targets: unknown[] = [];
  const views: [number, number][] = [];
  const paths: { m: Matrix; points: number[]; closed: boolean; width: number; color: number }[] = [];
  const backend: Backend = {
    kind: "2d",
    raw: { kind: "2d", ctx: {} as CanvasRenderingContext2D },
    begin: () => {},
    quad: (m, src, sx, sy, sw, sh, color, flash, smooth) =>
      quads.push({ m: [...m] as Matrix, src, uv: [sx, sy, sw, sh], color, flash, smooth }),
    path: (m, points, n, closed, width, color) =>
      paths.push({ m: [...m] as Matrix, points: Array.from(points).slice(0, n * 2), closed, width, color }),
    setBlend: (mode) => blends.push(mode),
    setClip: (rect) => clips.push(rect),
    setTarget: (t, _clear, w, h) => {
      targets.push(t);
      views.push([w, h]);
    },
    setShader: () => {},
    disposeTarget: () => {},
    end: () => {},
    resize: () => {},
    invalidate: () => {},
    dispose: () => {},
  };
  const draw = new Draw(backend, false);
  draw.begin("#000", 100, 100, 1);
  const quad = (i: number): Quad => {
    const q = quads[i];
    if (!q) throw new Error(`no quad ${i}`);
    return q;
  };
  return { draw, quads, quad, blends, clips, paths, targets, views };
}

/** Where the unit square's corner (u, v) lands. */
const at = (m: Matrix, u: number, v: number) => [m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]];

describe("toRGBA", () => {
  it("parses hex forms and passes numbers through", () => {
    expect(toRGBA("#cffb2d")).toBe(0xcffb2dff);
    expect(toRGBA("#fff")).toBe(0xffffffff);
    expect(toRGBA("#11223344")).toBe(0x11223344);
    expect(toRGBA(0x01020304)).toBe(0x01020304);
  });
});

describe("Draw", () => {
  it("puts unrotated pixel-art sprites on whole pixels, but not smooth or rotated ones", () => {
    const { draw, quad } = recorder();
    const frame = { image: {} as TextureSource, x: 0, y: 0, w: 8, h: 8 };
    draw.sprite(frame, 10.4, 20.6);
    draw.sprite(frame, 10.4, 20.6, { smooth: true });
    draw.sprite(frame, 10.4, 20.6, { rotation: 0.5 });
    expect(at(quad(0).m, 0, 0)).toEqual([6, 17]);
    expect(at(quad(1).m, 0, 0)[0]).toBeCloseTo(6.4);
    expect(Number.isInteger(at(quad(2).m, 0, 0)[0])).toBe(false);
  });

  it("maps rects onto the unit square", () => {
    const { draw, quad } = recorder();
    draw.rect(10, 20, 30, 40, "#ff0000");
    expect(at(quad(0).m, 0, 0)).toEqual([10, 20]);
    expect(at(quad(0).m, 1, 1)).toEqual([40, 60]);
    expect(quad(0).src).toBeNull();
    expect(quad(0).color).toBe(0xff0000ff);
  });

  it("composes push/translate/scale/pop and throws on unbalanced pop", () => {
    const { draw, quad } = recorder();
    draw.push();
    draw.translate(50, 50);
    draw.scale(2);
    draw.rect(0, 0, 1, 1, "#fff");
    draw.pop();
    draw.rect(0, 0, 1, 1, "#fff");
    expect(at(quad(0).m, 1, 1)).toEqual([52, 52]);
    expect(at(quad(1).m, 1, 1)).toEqual([1, 1]);
    expect(() => draw.pop()).toThrow(/without a matching push/);
  });

  it("anchors, flips and rotates sprites, passing source rect, flash and filtering", () => {
    const { draw, quad } = recorder();
    const image = { width: 64, height: 64 } as unknown as TextureSource;
    draw.sprite({ image, x: 16, y: 0, w: 16, h: 8 }, 100, 100, { origin: [0.5, 1], flipX: true, flash: 0.5 });
    const q = quad(0);
    expect(q.uv).toEqual([16, 0, 16, 8]);
    expect(at(q.m, 0, 0)).toEqual([108, 92]); // flipped: left edge maps to the right
    expect(at(q.m, 1, 1)).toEqual([92, 100]);
    expect(q.flash).toBe(0.5);
    expect(q.smooth).toBe(false);
    draw.sprite({ image, x: 0, y: 0, w: 10, h: 10 }, 0, 0, { rotation: Math.PI / 2 });
    const [x, y] = at(quad(1).m, 0, 0);
    expect(x).toBeCloseTo(5);
    expect(y).toBeCloseTo(-5);
  });

  it("multiplies global and per-draw alpha into the colour", () => {
    const { draw, quad } = recorder();
    draw.alpha = 0.5;
    draw.sprite({ image: {} as TextureSource, x: 0, y: 0, w: 1, h: 1 }, 0, 0, { alpha: 0.5 });
    expect(quad(0).color & 0xff).toBe(64);
  });

  it("applies the camera view and restores afterwards", () => {
    const { draw, quad } = recorder();
    // What a centred 100x100 camera at (200, 50) returns.
    const camera = { view: (): Matrix => [1, 0, 0, 1, 50 - 200, 50 - 50] };
    draw.withCamera(camera, () => draw.rect(200, 50, 1, 1, "#fff"));
    draw.rect(0, 0, 1, 1, "#fff");
    expect(at(quad(0).m, 0, 0)).toEqual([50, 50]);
    expect(at(quad(1).m, 0, 0)).toEqual([0, 0]);
  });

  it("draws lines as rotated rects and forwards blend modes", () => {
    const { draw, quad, blends } = recorder();
    draw.blend("add");
    draw.line(0, 0, 0, 10, 2, "#fff");
    const [x, y] = at(quad(0).m, 1, 0.5);
    expect(x).toBeCloseTo(0);
    expect(y).toBeCloseTo(10);
    expect(blends.at(-1)).toBe("add");
  });
});

describe("Draw.clip", () => {
  it("clips in backing pixels, intersects nested clips and restores", () => {
    const { draw, clips } = recorder();
    draw.renderScale = 2;
    draw.translate(10, 0);
    draw.clip(0, 0, 50, 40, () => {
      draw.clip(30, 20, 100, 100, () => {});
    });
    expect(clips).toEqual([{ x: 20, y: 0, w: 100, h: 80 }, { x: 80, y: 40, w: 40, h: 40 }, { x: 20, y: 0, w: 100, h: 80 }, null]);
  });

  it("restores the clip even if the callback throws", () => {
    const { draw, clips } = recorder();
    expect(() =>
      draw.clip(0, 0, 10, 10, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(clips.at(-1)).toBeNull();
  });
});

describe("text cache", () => {
  // A stand-in OffscreenCanvas: enough 2D context for measuring and filling text.
  beforeEach(() => {
    const ctx = {
      font: "",
      fillStyle: "",
      textBaseline: "",
      scale() {},
      fillText() {},
      setTransform() {},
      clearRect() {},
      drawImage() {},
      measureText: (t: string) => ({ width: t.length * 8, fontBoundingBoxAscent: 12, fontBoundingBoxDescent: 4 }),
    };
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          public width: number,
          public height: number,
        ) {}
        getContext() {
          return ctx;
        }
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps every string on screen, however many, instead of re-rasterising them each frame", () => {
    const evicted: TextureSource[] = [];
    const { draw, quads } = recorder();
    (draw as unknown as { backend: Backend }).backend.invalidate = (src) => evicted.push(src);
    const frame = () => {
      draw.begin("#000", 100, 100, 1);
      for (let i = 0; i < 600; i++) draw.text(String(i), 0, 0);
    };
    frame();
    frame();
    frame();
    // 600 distinct strings a frame, well over the 256 floor: none evicted while they're still drawn.
    expect(evicted).toHaveLength(0);
    // Each frame drew the same 600 cached canvases.
    expect(quads[0]?.src).toBe(quads[600]?.src);
    expect(quads[0]?.src).toBe(quads[1200]?.src);
  });

  it("still evicts strings that left the screen", () => {
    const evicted: TextureSource[] = [];
    const { draw } = recorder();
    (draw as unknown as { backend: Backend }).backend.invalidate = (src) => evicted.push(src);
    for (let f = 0; f < 4; f++) {
      draw.begin("#000", 100, 100, 1);
      for (let i = 0; i < 200; i++) draw.text(`${f}:${i}`, 0, 0);
    }
    expect(evicted.length).toBeGreaterThan(0);
  });
  it("keeps the own-canvas cache bounded while strings keep changing", () => {
    const evicted: TextureSource[] = [];
    const { draw } = recorder();
    (draw as unknown as { backend: Backend }).backend.invalidate = (src) => evicted.push(src);
    let made = 0;
    const Canvas = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      "OffscreenCanvas",
      class extends Canvas {
        constructor(w: number, h: number) {
          super(w, h);
          made++;
        }
      },
    );
    // A timer: 100 new strings a frame, none of them ever drawn again.
    for (let f = 0; f < 60; f++) {
      draw.begin("#000", 100, 100, 1);
      for (let i = 0; i < 100; i++) draw.text(`${f}:${i}`, 0, 0);
    }
    // This frame's and last frame's 200 are live; the 256 floor plus those is all the cache may keep.
    expect(made - evicted.length).toBeLessThanOrEqual(512);
  });

  /** A recorder whose backend can upload regions, so text goes into atlas pages (the WebGL2 path). */
  const atlas = () => {
    const r = recorder();
    const updates: { dst: TextureSource; x: number; y: number; w: number; h: number }[] = [];
    (r.draw as unknown as { backend: Backend }).backend.update = (dst, x, y, _from, w, h) => updates.push({ dst, x, y, w, h });
    return { ...r, updates };
  };

  it("packs strings into shared pages and uploads only each new string's rectangle", () => {
    const { draw, quads, updates } = atlas();
    for (let f = 0; f < 2; f++) {
      draw.begin("#000", 100, 100, 1);
      for (let i = 0; i < 600; i++) draw.text(String(i), 0, 0);
    }
    // One upload per new string, none for strings already cached.
    expect(updates).toHaveLength(600);
    // 600 short strings fit on one page, so they all share one texture (one batch).
    expect(new Set(quads.map((q) => q.src)).size).toBe(1);
    // No two strings overlap on the page.
    const rects = updates.map((u) => [u.x, u.y, u.x + u.w, u.y + u.h]);
    const overlap = rects.some((a, i) => rects.some((b, j) => i !== j && a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]));
    expect(overlap).toBe(false);
    // Each quad reads its string's rectangle.
    expect(quads[0]?.uv).toEqual([updates[0]?.x, updates[0]?.y, updates[0]?.w, updates[0]?.h]);
  });

  it("recycles pages whose strings left the screen, and never one still on it", () => {
    const { draw, quads, updates } = atlas();
    for (let f = 0; f < 40; f++) {
      draw.begin("#000", 100, 100, 1);
      // 4,000 new strings a frame: more than a page holds, so pages fill and must be recycled.
      for (let i = 0; i < 4000; i++) draw.text(`${f}:${i}`, 0, 0);
    }
    const pages = new Set(updates.map((u) => u.dst));
    // Bounded: about five pages a frame, and this frame's and last frame's must stay, so about ten in all,
    // rather than five more every frame.
    expect(pages.size).toBeLessThanOrEqual(12);
    // Within the last frame, no rectangle was written twice (a recycled page never held a string drawn that frame).
    const last = updates.slice(-4000).map((u) => `${String(pages.size && [...pages].indexOf(u.dst))}:${u.x}:${u.y}`);
    expect(new Set(last).size).toBe(last.length);
    expect(quads.length).toBe(160000);
  });

  // ---- Acceptance lifecycle harness (A1–A5) -----------------------------------------------
  // A canvas whose 2D context tags every fillText with the string it was asked to draw, so a
  // quad sampling a recycled atlas region can be checked for the exact current content.
  class LifeCtx {
    font = "16px sans-serif";
    fillStyle = "#fff";
    textBaseline = "alphabetic";
    tag: string | null = null;
    scale(): void {}
    setTransform(): void {}
    clearRect(): void {}
    drawImage(): void {}
    fillText(text: string): void {
      this.tag = text;
    }
    measureText(t: string) {
      const px = Number(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? 16);
      const k = px / 16;
      return {
        width: t.length * 8 * k,
        fontBoundingBoxAscent: 12 * k,
        fontBoundingBoxDescent: 4 * k,
        actualBoundingBoxAscent: 12 * k,
        actualBoundingBoxDescent: 4 * k,
      };
    }
  }
  class LifeCanvas {
    static created = 0;
    readonly ctx = new LifeCtx();
    constructor(
      public width: number,
      public height: number,
    ) {
      LifeCanvas.created++;
    }
    getContext(): LifeCtx {
      return this.ctx;
    }
  }
  interface LifeQuad {
    src: LifeCanvas;
    uv: number[];
    label: string;
  }
  interface LifeHarness {
    draw: Draw;
    tc: () => { entries: Map<string, unknown>; pages: unknown[]; frame: number; quads: number };
    quads: LifeQuad[];
    updates: { dst: LifeCanvas; x: number; y: number; w: number; h: number; tag: string }[];
    evicted: TextureSource[];
    start: (labels: string[]) => void;
    verify: (frame: number) => number;
  }
  function lifeHarness(atlas: boolean): LifeHarness {
    const quads: LifeQuad[] = [];
    const updates: LifeHarness["updates"] = [];
    const evicted: TextureSource[] = [];
    const mirror = new Map<LifeCanvas, Map<number, string>>();
    let labels: string[] = [];
    const stamp = (dst: LifeCanvas, x: number, y: number, w: number, h: number, tag: string) => {
      let m = mirror.get(dst);
      if (!m) {
        m = new Map();
        mirror.set(dst, m);
      }
      const pts: [number, number][] = [
        [x + (w >> 1), y + (h >> 1)],
        [x + 1, y + 1],
        [x + w - 2, y + 1],
        [x + 1, y + h - 2],
        [x + w - 2, y + h - 2],
      ];
      for (const [px, py] of pts)
        if (px >= 0 && py >= 0 && px < dst.width && py < dst.height) m.set(py * dst.width + px, tag);
    };
    const backend: Backend = {
      kind: "2d",
      raw: { kind: "2d", ctx: {} as CanvasRenderingContext2D },
      begin: () => {},
      quad: (_m, src, sx, sy, sw, sh) =>
        quads.push({ src: src as LifeCanvas, uv: [sx, sy, sw, sh], label: labels[quads.length] ?? "" }),
      path: () => {},
      setBlend: () => {},
      setClip: () => {},
      setTarget: () => {},
      setShader: () => {},
      disposeTarget: () => {},
      end: () => {},
      resize: () => {},
      invalidate: (src) => {
        evicted.push(src);
        mirror.delete(src as LifeCanvas);
      },
      dispose: () => {},
    };
    if (atlas)
      backend.update = (dst, x, y, from, w, h) => {
        const tag = (from as LifeCanvas).ctx.tag ?? "<none>";
        updates.push({ dst: dst as LifeCanvas, x, y, w, h, tag });
        stamp(dst as LifeCanvas, x, y, w, h, tag);
      };
    const draw = new Draw(backend, false);
    return {
      draw,
      tc: () => (draw as unknown as { textCache: LifeHarness["tc"] }).textCache,
      quads,
      updates,
      evicted,
      start: (ls) => {
        labels = ls;
        quads.length = 0;
      },
      verify: (frame) => {
        let corrupt = 0;
        for (let i = 0; i < quads.length; i++) {
          const q = quads[i] as LifeQuad;
          const [sx, sy, sw, sh] = q.uv;
          const m = mirror.get(q.src);
          // Sample the rectangle centre: atlas pages are tagged through region updates, own canvases carry their fillText tag.
          const actual = m ? m.get((sy + (sh >> 1)) * q.src.width + sx + (sw >> 1)) : q.src.ctx.tag;
          if (actual !== q.label) {
            corrupt++;
            if (corrupt <= 2)
              console.log(`life corruption f${frame} q${i}: expect ${JSON.stringify(q.label)} got ${JSON.stringify(actual)} uv=${JSON.stringify(q.uv)}`);
          }
        }
        return corrupt;
      },
    };
  }
  /** Pairwise rectangle overlap among entries inside the current/last-frame protection window. */
  function liveRectOverlaps(tc: LifeHarness["tc"] extends () => infer T ? T : never): number {
    let overlaps = 0;
    const byCanvas = new Map<LifeCanvas, Array<{ sx: number; sy: number; sw: number; sh: number; frame: number }>>();
    for (const e of tc.entries.values() as Iterable<{ src: LifeCanvas; sx: number; sy: number; sw: number; sh: number; frame: number; page: unknown }>) {
      if (e.frame < tc.frame - 1) continue;
      const arr = byCanvas.get(e.src) ?? [];
      arr.push(e);
      byCanvas.set(e.src, arr);
    }
    for (const arr of byCanvas.values())
      for (let i = 0; i < arr.length; i++)
        for (let j = i + 1; j < arr.length; j++) {
          const a = arr[i] as { sx: number; sy: number; sw: number; sh: number };
          const b = arr[j] as { sx: number; sy: number; sw: number; sh: number };
          if (a.sx < b.sx + b.sw && b.sx < a.sx + a.sw && a.sy < b.sy + b.sh && b.sy < a.sy + a.sh) overlaps++;
        }
    return overlaps;
  }

  it("A1 keeps every active label on the same source region and never overlaps the live window", () => {
    vi.stubGlobal("OffscreenCanvas", LifeCanvas);
    const h = lifeHarness(true);
    const P = 240;
    const C = 300;
    const F = 6;
    const first = new Map<string, { src: LifeCanvas; uv: string }>();
    let corrupt = 0;
    let overlaps = 0;
    for (let f = 0; f < F; f++) {
      h.draw.begin("#000", 1000, 600, 1);
      const labels = [...Array.from({ length: P }, (_, i) => `anchor-${i}`), ...Array.from({ length: C }, (_, i) => `f${f}-churn-${i}`)];
      h.start(labels);
      for (const t of labels) h.draw.text(t, 0, 0);
      h.draw.end();
      corrupt += h.verify(f);
      overlaps += liveRectOverlaps(h.tc());
      if (f === 0)
        for (const q of h.quads)
          if (q.label.startsWith("anchor-")) first.set(q.label, { src: q.src, uv: q.uv.join(",") });
      if (f === F - 1)
        for (const q of h.quads) {
          const prev = first.get(q.label);
          if (q.label.startsWith("anchor-")) {
            expect(prev).toBeTruthy();
            expect(q.src).toBe(prev?.src);
            expect(q.uv.join(",")).toBe(prev?.uv);
          }
        }
    }
    expect(corrupt).toBe(0);
    expect(overlaps).toBe(0);
  });

  it("A2 regenerates one string per scale/font and reuses a region only for matching parameters", () => {
    vi.stubGlobal("OffscreenCanvas", LifeCanvas);
    const h = lifeHarness(true);
    const T = "同一段文字 Abc";
    const phases = [
      { scale: 1, font: "16px sans-serif" },
      { scale: 2, font: "16px sans-serif" },
      { scale: 1, font: "32px sans-serif" },
    ];
    const quads: LifeQuad[] = [];
    for (const p of phases) {
      h.draw.begin("#000", 800, 400, p.scale);
      h.start([T]);
      h.draw.text(T, 10, 10, { font: p.font });
      h.draw.end();
      expect(h.verify(0)).toBe(0);
      const q = h.quads[0] as LifeQuad;
      quads.push(q);
      // The quad reads exactly the entry's stored rectangle.
      const e = [...h.tc().entries.values()].find(
        (en) => (en as { src: unknown }).src === q.src && (en as { sx: number }).sx === q.uv[0] && (en as { sy: number }).sy === q.uv[1] && (en as { sw: number }).sw === q.uv[2] && (en as { sh: number }).sh === q.uv[3],
      );
      expect(e).toBeTruthy();
    }
    // The mock metrics scale linearly with the CSS px size and the render scale.
    expect((quads[1] as LifeQuad).uv[2]).toBe((quads[0] as LifeQuad).uv[2] * 2);
    expect((quads[1] as LifeQuad).uv[3]).toBe((quads[0] as LifeQuad).uv[3] * 2);
    expect((quads[2] as LifeQuad).uv[2] as number).toBeGreaterThan((quads[0] as LifeQuad).uv[2] as number);
    // Three parameter sets own three distinct storage regions.
    expect(new Set(quads.map((q) => `${q.src === quads[0]?.src ? "p" : "d"}:${q.uv.join(",")}`)).size).toBe(3);
    expect(liveRectOverlaps(h.tc())).toBe(0);
    // Re-drawing the first parameter set reuses its exact source and rectangle.
    h.draw.begin("#000", 800, 400, 1);
    h.start([T]);
    h.draw.text(T, 10, 10, { font: phases[0]?.font });
    h.draw.end();
    const again = h.quads[0] as LifeQuad;
    expect(again.src).toBe((quads[0] as LifeQuad).src);
    expect(again.uv).toEqual((quads[0] as LifeQuad).uv);
  });

  it("A2 cache keys cannot alias different font/text tuples that contain the separator", () => {
    vi.stubGlobal("OffscreenCanvas", LifeCanvas);
    const h = lifeHarness(true);
    // Under the old `${scale}|${font}|${text}` encoding these two distinct tuples produced the
    // same key "1|f|a|b|c", so the second string drew the first string's cached pixels.
    h.draw.begin("#000", 100, 100, 1);
    h.start(["a|b|c"]);
    h.draw.text("a|b|c", 0, 0, { font: "f" });
    h.draw.end();
    expect(h.verify(0)).toBe(0);
    h.draw.begin("#000", 100, 100, 1);
    h.start(["b|c"]);
    h.draw.text("b|c", 0, 0, { font: "f|a" });
    h.draw.end();
    expect(h.verify(1)).toBe(0);
  });

  it("A3 the atlas footprint converges instead of growing with thousands of churn frames", () => {
    vi.stubGlobal("OffscreenCanvas", LifeCanvas);
    const h = lifeHarness(true);
    const F = 2400;
    const PER = 500;
    let corrupt = 0;
    let maxPages = 0;
    let maxEntries = 0;
    const latePages: number[] = [];
    for (let f = 0; f < F; f++) {
      h.draw.begin("#000", 1920, 1080, 1);
      const labels = Array.from({ length: PER }, (_, i) => `f${f}-item-${i}`);
      h.start(labels);
      for (const t of labels) h.draw.text(t, 0, 0);
      h.draw.end();
      corrupt += h.verify(f);
      const c = h.tc();
      maxPages = Math.max(maxPages, c.pages.length);
      maxEntries = Math.max(maxEntries, c.entries.size);
      if (f >= F - 300) latePages.push(c.pages.length);
    }
    const distinctPageCanvases = new Set(h.updates.map((u) => u.dst)).size;
    expect(corrupt).toBe(0);
    // 1.2 million distinct strings over 2400 frames reuse a small, stable page set.
    expect(maxPages).toBeLessThanOrEqual(12);
    expect(Math.max(...latePages)).toBeLessThanOrEqual(12);
    expect(Math.min(...latePages)).toBeGreaterThan(0);
    expect(distinctPageCanvases).toBeLessThanOrEqual(12);
    // The entry map holds roughly the current plus the protected previous frame, not all generations.
    expect(maxEntries).toBeLessThanOrEqual(PER * 4);
  }, 180000);

  it("A4 per-frame draw count and distinct atlas sources stay flat under churn", () => {
    vi.stubGlobal("OffscreenCanvas", LifeCanvas);
    const h = lifeHarness(true);
    const F = 400;
    const PER = 800;
    const lateSources: number[] = [];
    for (let f = 0; f < F; f++) {
      h.draw.begin("#000", 100, 100, 1);
      const labels = Array.from({ length: PER }, (_, i) => `k${f}-${i}`);
      h.start(labels);
      for (const t of labels) h.draw.text(t, 0, 0);
      h.draw.end();
      expect(h.draw.drawCalls).toBe(PER);
      if (f >= F - 50) lateSources.push(new Set(h.quads.map((q) => q.src)).size);
    }
    expect(Math.max(...lateSources)).toBeLessThanOrEqual(12);
    expect(Math.max(...lateSources) - Math.min(...lateSources)).toBeLessThanOrEqual(3);
  }, 120000);

  it("A5 repeated stress runs stay content-correct and bounded", () => {
    vi.stubGlobal("OffscreenCanvas", LifeCanvas);
    for (let run = 0; run < 3; run++) {
      const h = lifeHarness(true);
      let corrupt = 0;
      let maxPages = 0;
      for (let f = 0; f < 120; f++) {
        h.draw.begin("#000", 100, 100, 1);
        const labels = Array.from({ length: 400 }, (_, i) => `r${run}f${f}-${i}`);
        h.start(labels);
        for (const t of labels) h.draw.text(t, 0, 0);
        h.draw.end();
        corrupt += h.verify(f);
        maxPages = Math.max(maxPages, h.tc().pages.length);
      }
      expect(corrupt).toBe(0);
      expect(maxPages).toBeLessThanOrEqual(12);
    }
  }, 120000);

  it("the own-canvas path (Canvas 2D fallback / oversized strings) reclaims stale strings and stays bounded", () => {
    vi.stubGlobal("OffscreenCanvas", LifeCanvas);
    LifeCanvas.created = 0;
    const h = lifeHarness(false);
    const F = 500;
    const PER = 300;
    let corrupt = 0;
    let maxOwn = 0;
    const ownSamples: number[] = [];
    for (let f = 0; f < F; f++) {
      h.draw.begin("#000", 100, 100, 1);
      const labels = Array.from({ length: PER }, (_, i) => `own${f}-${i}`);
      h.start(labels);
      for (const t of labels) h.draw.text(t, 0, 0);
      h.draw.end();
      corrupt += h.verify(f);
      const own = [...h.tc().entries.values()].filter((e) => !(e as { page: unknown }).page).length;
      maxOwn = Math.max(maxOwn, own);
      if (f % 50 === 0 || f === F - 1) ownSamples.push(own);
    }
    expect(corrupt).toBe(0);
    expect(h.evicted.length).toBeGreaterThan(0);
    // Peak during the ramp is O(PER); the long-run plateau (last samples) converges to the 2-frame protected window.
    expect(maxOwn).toBeLessThanOrEqual(PER * 4 + 256);
    expect(Math.max(...ownSamples.slice(-4))).toBeLessThanOrEqual(PER * 3 + 256);
    // Constructed canvases minus invalidated (evicted) ones are the live own canvases plus the 1px measure canvas.
    expect(LifeCanvas.created - h.evicted.length).toBeLessThanOrEqual(PER * 3 + 512);
  }, 120000);
});

describe("shapes", () => {
  it("sends polygons, polylines, round rects and rings as paths", () => {
    const { draw, paths } = recorder();
    polygon(draw, [0, 0, 10, 0, 5, 8], "#f00");
    polyline(draw, [0, 0, 10, 10], 2, "#0f0");
    roundRect(draw, 0, 0, 40, 20, 5, "#00f", 1);
    ring(draw, 50, 50, 10, 2, "#fff");
    polyline(draw, [0, 0, 1, 1], 0, "#fff"); // zero width draws nothing
    expect(paths.map((p) => [p.closed, p.width])).toEqual([
      [true, 0],
      [false, 2],
      [true, 1],
      [true, 2],
    ]);
    expect(paths[0]?.points).toEqual([0, 0, 10, 0, 5, 8]);
    // Every round-rect point stays inside the rect.
    const rr = paths[2]?.points ?? [];
    for (let i = 0; i < rr.length; i += 2) {
      expect(rr[i]).toBeGreaterThanOrEqual(-1e-6);
      expect(rr[i]).toBeLessThanOrEqual(40 + 1e-6);
      expect(rr[i + 1]).toBeGreaterThanOrEqual(-1e-6);
      expect(rr[i + 1]).toBeLessThanOrEqual(20 + 1e-6);
    }
  });
});

describe("roundRect", () => {
  it("sends all four corners, however many segments each needs", () => {
    const { draw, paths } = recorder();
    roundRect(draw, 0, 0, 100, 100, 20, "#fff");
    const pts = paths[0]?.points ?? [];
    expect(pts.length % 8).toBe(0);
    expect(pts.every(Number.isFinite)).toBe(true);
    // The last corner (top-left) ends back at the top edge.
    expect(pts.at(-2)).toBeCloseTo(20);
    expect(pts.at(-1)).toBeCloseTo(0);
  });
});

describe("whole-image frames", () => {
  it("doesn't remember an image's size from before it loaded", () => {
    const { draw, quad } = recorder();
    const img = { naturalWidth: 0, naturalHeight: 0 } as unknown as HTMLImageElement;
    draw.sprite(img, 0, 0);
    img.naturalWidth = 16;
    img.naturalHeight = 8;
    draw.sprite(img, 0, 0);
    expect(quad(1).uv).toEqual([0, 0, 16, 8]);
  });

  it("invalidate() forgets a source's size as well as its pixels", () => {
    const { draw, quad } = recorder();
    const canvas = { width: 8, height: 8 } as unknown as HTMLCanvasElement;
    draw.sprite(canvas, 0, 0);
    canvas.width = 16;
    draw.invalidate(canvas);
    draw.sprite(canvas, 0, 0);
    expect(quad(1).uv).toEqual([0, 0, 16, 8]);
  });
});

describe("nineSlice and tiled", () => {
  const image = { width: 30, height: 30 } as unknown as HTMLImageElement;

  it("nineSlice keeps corners at source size and stretches the rest", () => {
    const { draw, quads } = recorder();
    nineSlice(draw, image, 0, 0, 100, 50, 10);
    expect(quads).toHaveLength(9);
    // Top-left corner: 10 × 10 from (0, 0); centre: 80 × 30 from the middle 10 × 10.
    expect(quads[0]?.m).toEqual([10, 0, 0, 10, 0, 0]);
    expect(quads[0]?.uv).toEqual([0, 0, 10, 10]);
    expect(quads[4]?.m).toEqual([80, 0, 0, 30, 10, 10]);
    expect(quads[4]?.uv).toEqual([10, 10, 10, 10]);
  });

  it("nineSlice shrinks corners evenly when the box is too small", () => {
    const { draw, quads } = recorder();
    nineSlice(draw, image, 0, 0, 10, 40, [10, 10, 10, 10]);
    // Middle column collapses; corners are 5 wide.
    expect(quads).toHaveLength(6);
    expect(quads[0]?.m[0]).toBe(5);
  });

  it("puts pixel-art panels and tiles on whole units without gaps", () => {
    const { draw, quads } = recorder();
    draw.translate(0.4, 0.6);
    tiled(draw, { image, x: 0, y: 0, w: 10, h: 10 }, 0, 0, 25, 10, { offsetX: 5 });
    for (const q of quads) expect(Number.isInteger(q.m[4]) && Number.isInteger(q.m[0])).toBe(true);
    // Each tile starts where the last ended.
    for (let i = 1; i < quads.length; i++) expect(quads[i]?.m[4]).toBe((quads[i - 1]?.m[4] ?? 0) + (quads[i - 1]?.m[0] ?? 0));
  });

  it("refuses a tiling that would hang the tab", () => {
    const { draw } = recorder();
    expect(() => tiled(draw, { image, x: 0, y: 0, w: 10, h: 10 }, 0, 0, 1000, 1000, { scale: 0.001 })).toThrow(/tiles/);
  });

  it("tiled repeats the frame, clipping and scrolling the edge tiles", () => {
    const { draw, quads } = recorder();
    tiled(draw, { image, x: 0, y: 0, w: 10, h: 10 }, 0, 0, 25, 10, { offsetX: 5 });
    // Tiles start 5 px early: [0,5) [5,15) [15,25).
    expect(quads.map((q) => [q.m[4], q.m[0], q.uv[0], q.uv[2]])).toEqual([
      [0, 5, 5, 5],
      [5, 10, 0, 10],
      [15, 10, 0, 10],
    ]);
  });
});

describe("mask", () => {
  it("draws content and shape offscreen, masks, composites, and restores state", () => {
    const { draw, quads, blends, targets } = recorder();
    draw.blend("add");
    draw.alpha = 0.5;
    mask(
      draw,
      () => draw.rect(0, 0, 10, 10, "#fff"),
      () => draw.rect(0, 0, 50, 50, "#f00"),
    );
    // content, cover, back to content for the mask quad, then the canvas.
    expect(targets).toHaveLength(4);
    expect(targets[0]).toBe(targets[2]);
    expect(targets[3]).toBeNull();
    expect(blends).toContain("mask");
    expect(blends.at(-1)).toBe("add");
    expect(draw.alpha).toBe(0.5);
    // Two drawn rects, the mask quad and the composite, which covers the whole canvas.
    expect(quads).toHaveLength(4);
    expect(quads[3]?.m).toEqual([100, 0, 0, 100, 0, 0]);
    expect(quads[3]?.src).toBe(targets[0]);
  });

  it("keeps logical units inside a mask on a 2× screen, through a nested into() and a nested mask", () => {
    const { draw, quads, views } = recorder();
    draw.begin("#000", 50, 25, 2);
    draw.resize(100, 50);
    const t = draw.createTarget(8, 8);
    mask(
      draw,
      () => draw.rect(0, 0, 50, 25, "#fff"),
      () => {
        draw.into(t, () => {});
        draw.rect(0, 0, 10, 10, "#f00");
        mask(
          draw,
          () => draw.rect(0, 0, 50, 25, "#fff"),
          () => draw.rect(0, 0, 10, 10, "#0f0"),
        );
      },
    );
    // The rect after into() and the one inside the inner mask are both 10 logical units.
    const rects = quads.filter((q) => q.color === 0xff0000ff || q.color === 0x00ff00ff);
    expect(rects.map((q) => q.m)).toEqual([
      [10, 0, 0, 10, 0, 0],
      [10, 0, 0, 10, 0, 0],
    ]);
    // Every pass is told the destination's logical size, never the pooled target's pixels.
    expect(views.filter(([w, h]) => w === 100 && h === 50)).toHaveLength(0);
  });
});

describe("sprites with a detached array", () => {
  const detached = () => {
    const a = new Float32Array(new ArrayBuffer(16));
    structuredClone(a.buffer, { transfer: [a.buffer] });
    return a;
  };
  const image = {} as TextureSource;

  afterEach(() => vi.restoreAllMocks());

  it("warns once per renderer and draws nothing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { draw, quads } = recorder();
    draw.sprites(image, detached());
    draw.sprites(image, detached());
    expect(quads).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/detached/);
  });

  it("warns for a detached array in each", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    recorder().draw.sprites(image, new Float32Array(4), 2, {}, { scale: detached() });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("stays quiet for an empty array", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    recorder().draw.sprites(image, new Float32Array(0));
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("sprites with frames across images", () => {
  afterEach(() => vi.restoreAllMocks());

  const setup = () => {
    const { draw } = recorder();
    const copies = vi.fn();
    (draw as unknown as { backend: Backend }).backend.copies = copies;
    return { draw, copies, a: {} as TextureSource, b: {} as TextureSource };
  };

  it("warns once per renderer in development", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { draw, copies, a, b } = setup();
    const frames = [
      { image: a, x: 0, y: 0, w: 8, h: 8 },
      { image: b, x: 0, y: 0, w: 8, h: 8 },
    ];
    draw.sprites(frames, new Float32Array(4), 2, {}, { frame: [0, 1] });
    draw.sprites(frames, new Float32Array(4), 2, {}, { frame: [1, 0] });
    expect(copies).toHaveBeenCalledTimes(2);
    expect(copies.mock.calls[0]?.[0].mixed).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/more than one image.*atlas/);
  });

  it("stays quiet for frames on one image", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { draw, a } = setup();
    const frames = [
      { image: a, x: 0, y: 0, w: 8, h: 8 },
      { image: a, x: 8, y: 0, w: 8, h: 8 },
    ];
    draw.sprites(frames, new Float32Array(4), 2, {}, { frame: [0, 1] });
    expect(warn).not.toHaveBeenCalled();
  });
});
