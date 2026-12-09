// pnpm test:web
// The per-texel rules of the photo bake, checked on the CPU mirror that the
// WGSL shaders are built around: view weighting, the robust outlier test,
// photo/vertex composition, gutter fill and the coverage statistic.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALPHA_VERTEX,
  composeTexel,
  coverageFromRgba,
  dilateTexel,
  featherFromDistance,
  fallbackColour,
  GRAZING_EVIDENCE,
  luminance,
  OUTLIER,
  outlierFactor,
  viewOutlierFactor,
  viewWeight,
} from "./bakeMath.ts";

const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test("view weight: frontal views dominate, grazing views fade, back views are ignored", () => {
  const frontal = viewWeight(1, 1);
  const mid = viewWeight(0.7, 1);
  const grazing = viewWeight(0.3, 1);
  const back = viewWeight(-0.5, 1);
  near(frontal.raw, 1);
  near(mid.raw, 0.7 ** 6);
  near(grazing.raw, 0.3 ** 6);
  assert.ok(frontal.w > mid.w && mid.w > grazing.w && grazing.w > 0, "weights must decrease with the angle");
  assert.equal(back.w, 0, "a view from behind must not paint the surface");
  // a frontal view wins even if the grazing one were duplicated many times
  assert.ok(frontal.w > 5 * grazing.w);
});

test("view weight: the mask feather fades to zero at the subject's edge", () => {
  near(featherFromDistance(0), 0);
  near(featherFromDistance(40), 1);
  near(featherFromDistance(400), 1);
  const edge = viewWeight(1, featherFromDistance(1));
  const inside = viewWeight(1, 1);
  assert.ok(edge.w < 0.01 * inside.w, "a texel 1 px from the mask border must nearly not count");
  assert.ok(edge.w > 0, "the last texel inside the mask must still contribute a little (no hard step)");
  // a single valid view (weight 1e-3 floor) still makes the texel photo-coloured
  assert.ok(viewWeight(1, 1e-6).w > 0);
});

test("outlier test: a colour cast is rejected, an exposure difference is not", () => {
  const ref = [0.5, 0.4, 0.3] as const;
  // a view twice as bright (different exposure) is not an outlier
  assert.equal(outlierFactor(0), 1);
  const brighter = viewOutlierFactor([1, 0.8, 0.6], ref, 3, 1, 3);
  near(brighter, 1);
  // a blue reflection instead of skin is
  assert.ok(viewOutlierFactor([0.2, 0.3, 0.8], ref, 3, 1, 3) < 0.25);
  // a slightly different shade (within the threshold) stays
  assert.equal(outlierFactor(OUTLIER * 0.9), 1);
  // and the factor is continuous: halfway is partly faded, not a hard cut
  const half = outlierFactor(OUTLIER * 1.5);
  assert.ok(half > 0 && half < 1, `halfway factor ${half}`);
  assert.equal(outlierFactor(OUTLIER * 2), 0);
  // with fewer than three views there is no reference to compare to
  assert.equal(viewOutlierFactor([0.2, 0.3, 0.8], ref, 1, 0.6, 1), 1);
});

test("outlier test: a lone bad view does not drag the reference towards itself", () => {
  const bad = [0.05, 0.05, 0.95] as const;
  const good = [0.55, 0.45, 0.4] as const;
  // two good views (weight 0.6 each) and one bad, 0.4 of the total 1.6
  const mean = [
    (good[0] * 1.2 + bad[0] * 0.4) / 1.6,
    (good[1] * 1.2 + bad[1] * 0.4) / 1.6,
    (good[2] * 1.2 + bad[2] * 0.4) / 1.6,
  ] as const;
  assert.ok(viewOutlierFactor(bad, mean, 1.6, 0.4, 3) < 0.25, "the bad view must be rejected");
  near(viewOutlierFactor(good, mean, 1.6, 0.6, 3), 1, 0.05);
});

test("luma is exposure-invariant enough for the outlier test", () => {
  near(luminance([1, 1, 1]), 1);
  // scaling a colour scales its luma: the normalization cancels it exactly
  const c = [0.3, 0.5, 0.2] as const;
  const scaled = [0.6, 1.0, 0.4] as const;
  near(luminance(scaled) / luminance(c), 2);
});

test("compose: a frontal view gives a photo texel, a grazing-only one keeps the vertex colour", () => {
  const base = [0.3, 0.3, 0.3] as const;
  const photo = [0.8, 0.6, 0.5] as const;
  const frontal = composeTexel({
    base,
    fallback: [0.5, 0.5, 0.5],
    chartCovered: true,
    first: { rgb: photo, weight: 1 },
    second: { rgb: photo, weight: 1 },
    raw: 1,
    views: 4,
  });
  near(frontal.rgb[0], photo[0]);
  assert.equal(frontal.alpha, 1);

  const grazing = composeTexel({
    base,
    fallback: [0.5, 0.5, 0.5],
    chartCovered: true,
    first: { rgb: photo, weight: 1 },
    second: { rgb: photo, weight: 1 },
    raw: 0.3 ** 6,
    views: 1,
  });
  assert.ok(grazing.rgb[0] < base[0] + 0.02, `a lone grazing view ${grazing.rgb[0]} kept too much photo`);
  assert.equal(grazing.alpha, ALPHA_VERTEX, "a grazing-only texel reads as vertex colour");
  // ...but several grazing views on the same texel do get to colour it
  const many = composeTexel({
    base,
    fallback: [0.5, 0.5, 0.5],
    chartCovered: true,
    first: { rgb: photo, weight: 1 },
    second: { rgb: photo, weight: 1 },
    raw: 0.3 ** 6,
    views: 6,
  });
  assert.ok(many.rgb[0] > base[0] + 0.3, `six grazing views only gave ${many.rgb[0]}`);
  assert.equal(many.alpha, 1, "a texel several photos agree on is photo-coloured");
});

test("compose: several photos on a texel never fall back to vertex colour", () => {
  // every view was rejected by the robust pass (the photos disagree): the
  // consensus colour is still better than dropping to vertex colours
  const base = [0.2, 0.2, 0.2] as const;
  const consensus = [0.9, 0.1, 0.1] as const;
  const t = composeTexel({
    base,
    fallback: [0.5, 0.5, 0.5],
    chartCovered: true,
    first: { rgb: consensus, weight: 1 },
    second: { rgb: [0, 0, 0], weight: 0 },
    raw: 0,
    views: 5,
  });
  assert.equal(t.alpha, 1, "a seen texel must be photo-coloured");
  assert.ok(t.rgb[0] > base[0] + (consensus[0] - base[0]) * GRAZING_EVIDENCE * 0.95, `only ${t.rgb[0]}`);
});

test("compose: an unphotographed chart texel keeps a non-black base colour", () => {
  const none = { rgb: [0, 0, 0], weight: 0 };
  const t = composeTexel({
    base: [0, 0, 0],
    fallback: [0.45, 0.4, 0.35],
    chartCovered: true,
    first: none,
    second: none,
    raw: 0,
    views: 0,
  });
  assert.deepEqual(t.rgb, fallbackColour([0.45, 0.4, 0.35]));
  assert.equal(t.alpha, ALPHA_VERTEX, "it stays a mesh texel, not a hole");
  // a real vertex colour is kept as is
  const kept = composeTexel({
    base: [0.2, 0.3, 0.25],
    fallback: [0.5, 0.5, 0.5],
    chartCovered: true,
    first: none,
    second: none,
    raw: 0,
    views: 0,
  });
  assert.deepEqual(kept.rgb, [0.2, 0.3, 0.25]);
  // a seen but grazing texel on a black base still gets a colour, not a hole
  const black = composeTexel({
    base: [0, 0, 0],
    fallback: [0.4, 0.4, 0.4],
    chartCovered: true,
    first: { rgb: [0, 0, 0], weight: 1 },
    second: { rgb: [0, 0, 0], weight: 1 },
    raw: 0,
    views: 1,
  });
  assert.deepEqual(black.rgb, [0.4, 0.4, 0.4]);
  // outside the charts the texel stays empty regardless
  const outside = composeTexel({
    base: [0.2, 0.3, 0.25],
    fallback: [0.5, 0.5, 0.5],
    chartCovered: false,
    first: none,
    second: none,
    raw: 0,
    views: 0,
  });
  assert.equal(outside.alpha, 0);
});

test("compose: a fallback is a mid grey, never black", () => {
  assert.deepEqual(fallbackColour([0, 0, 0]), [0.5, 0.5, 0.5]);
  assert.deepEqual(fallbackColour([0.001, 0, 0]), [0.5, 0.5, 0.5]);
  const mean = [0.31, 0.27, 0.24] as const;
  assert.deepEqual(fallbackColour(mean), mean);
});

test("gutter: empty texels take their filled neighbours' mean, then count as filled", () => {
  const self = { rgb: [1, 0, 1] as const, filled: false };
  const filled = (c: readonly [number, number, number]) => ({ rgb: c, filled: true });
  const empty = { rgb: [1, 0, 1] as const, filled: false };
  const one = dilateTexel(self, [filled([0.2, 0.4, 0.6]), empty, empty]);
  assert.deepEqual(one.rgb, [0.2, 0.4, 0.6]);
  assert.ok(one.filled);
  // several neighbours average; a filled texel never changes
  const two = dilateTexel(self, [filled([0, 0, 0]), filled([1, 1, 1])]);
  assert.deepEqual(two.rgb, [0.5, 0.5, 0.5]);
  const keep = dilateTexel({ rgb: [0.1, 0.2, 0.3] as const, filled: true }, [filled([9, 9, 9])]);
  assert.deepEqual(keep.rgb, [0.1, 0.2, 0.3]);
  // nothing around: still empty, colour untouched (the outer gutter stays 0)
  const nothing = dilateTexel(self, [empty]);
  assert.equal(nothing.filled, false);
  assert.deepEqual(nothing.rgb, self.rgb);
});

test("coverage counts photo texels over the mesh's texels only", () => {
  const rgba = new Uint8ClampedArray([
    10, 20, 30, 255, // photo
    10, 20, 30, 204, // vertex colour
    0, 0, 0, 0, // outside the charts
    1, 2, 3, 200, // dilated gutter
  ]);
  near(coverageFromRgba(rgba), 0.5);
  assert.equal(coverageFromRgba(new Uint8ClampedArray(0)), 0);
});
