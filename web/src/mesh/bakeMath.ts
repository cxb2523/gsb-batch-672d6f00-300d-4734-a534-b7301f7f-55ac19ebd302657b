// The numbers and the per-texel rules of the photo bake, in one place: the
// WGSL shaders in bake.ts interpolate these constants, and the functions below
// are a CPU mirror of what the shaders do, so the rules (view weight, robust
// outlier test, photo/vertex composition, gutter fill) can be checked in Node
// without a GPU. Keep the two in step: when a rule changes here, change the
// shader too (bake.test.ts spells out the expected behaviour).

/** Min-pool radius (px) of the occlusion test. */
export const OCCLUDER_PX = 6;
/** Feather width (px at full resolution; the distance field is computed at ¼). */
export const FEATHER_PX = 40;
/** Distance field and feather resolution (1 texel of the field = Q px). */
export const Q = 4;
/** Distance (luma-normalized colours, Euclidean / √3, so it is on a 0–1
 *  scale) from the leave-one-out consensus at which a view starts fading out;
 *  twice this and it is gone. */
export const OUTLIER = 0.2;
/** The outlier test needs at least this many views on the texel. */
export const MIN_OUTLIER_VIEWS = 3;
/** cos⁶ of 0.4 and 0.6: below is grazing (the vertex colour is kept unless
 *  several photos agree), above is frontal (fully trusted). */
export const RAW_MIN = 0.4 ** 6;
export const RAW_FULL = 0.6 ** 6;
/** A texel seen by photos is coloured from them even when they all graze the
 *  surface: evidence ramps between these view counts. One grazing view stays
 *  vertex-coloured (it says little), four agree on the colour. */
export const EVIDENCE_LO = 1.2;
export const EVIDENCE_HI = 4.2;
/** Weight (0–1) given to a grazing but multiply-observed texel; the rest of
 *  the way to δ = 1 is the frontal term. */
export const GRAZING_EVIDENCE = 0.9;
/** Texels of chart-border dilation (xatlas padding is 4). */
export const GUTTER = 8;
/** Rec. 709 luma weights: the outlier test compares brightness-normalized
 *  colours, so an exposure difference is not mistaken for a bad view. */
export const LUMA: readonly [number, number, number] = [0.2126, 0.7152, 0.0722];
/** The vertex colour's alpha: 1 = photo colour, 0.8 = vertex colour only,
 *  0 = outside the charts. */
export const ALPHA_VERTEX = 0.8;

export type Rgb = readonly [number, number, number];

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** WGSL smoothstep. */
export function smoothstep(edge0: number, edge1: number, x: number) {
  const d = edge1 - edge0;
  const t = clamp01(d === 0 ? (x < edge0 ? 0 : 1) : (x - edge0) / d);
  return t * t * (3 - 2 * t);
}

export function mix(a: Rgb, b: Rgb, k: number): Rgb {
  const t = clamp01(k);
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** Feather value from the distance (px) to the outside of the subject mask
 *  (mask ∧ mesh silhouette): 0 at the border, 1 once `widthPx` inside. */
export function featherFromDistance(distancePx: number, widthPx = FEATHER_PX) {
  return Math.min(Math.max(distancePx, 0), widthPx) / widthPx;
}

export interface ViewWeight {
  /** cos⁶ of the angle between the normal and the view ray. */
  raw: number;
  /** `raw` faded to 0 over the last FEATHER_PX of the mask: the accumulation
   *  weight. Never exactly 0 inside the subject, so a single valid view still
   *  contributes. */
  w: number;
}

/** Weight of one view on a texel. `cos` = dot(normal, towards camera),
 *  `feather` in 0–1. Views from behind (cos ≤ 0) get no weight. */
export function viewWeight(cos: number, feather: number): ViewWeight {
  if (!(cos > 0) || !(feather > 0)) return { raw: 0, w: 0 };
  const c2 = cos * cos;
  const raw = c2 * c2 * c2;
  return { raw, w: raw * Math.max(smoothstep(0, 1, feather), 1e-3) };
}

export function luminance(c: Rgb) {
  return Math.max(LUMA[0] * c[0] + LUMA[1] * c[1] + LUMA[2] * c[2], 1e-3);
}

/** Difference between a view and a reference after matching their overall
 *  brightness: exposure differences between photos must not look like colour
 *  outliers, while a real colour cast (reflection, a hand in front, a wrong
 *  material) still does. Euclidean over √3 so the value is on a 0–1 scale. */
export function outlierDeviation(c: Rgb, ref: Rgb) {
  const s = luminance(ref) / luminance(c);
  const dr = c[0] * s - ref[0], dg = c[1] * s - ref[1], db = c[2] * s - ref[2];
  return Math.hypot(dr, dg, db) / Math.sqrt(3);
}

/** Weight multiplier of a view at `deviation` from the leave-one-out
 *  consensus: 1 below OUTLIER, fading to 0 at 2·OUTLIER (fully dropped). */
export function outlierFactor(deviation: number) {
  return 1 - smoothstep(OUTLIER, 2 * OUTLIER, deviation);
}

/** Robust test of one view, given the first pass's weighted sums. The
 *  reference is the mean *without* this view, so a single bad view cannot
 *  drag the reference towards itself (which would reject the good views
 *  instead). Returns 0 when there are too few views to tell. */
export function viewOutlierFactor(
  c: Rgb,
  mean: Rgb,
  totalWeight: number,
  selfWeight: number,
  views: number,
) {
  if (views < MIN_OUTLIER_VIEWS) return 1;
  const rest = totalWeight - selfWeight;
  if (!(rest > Math.max(0.05 * totalWeight, 1e-6))) return 1;
  const ref: Rgb = [
    clamp01((mean[0] * totalWeight - c[0] * selfWeight) / rest),
    clamp01((mean[1] * totalWeight - c[1] * selfWeight) / rest),
    clamp01((mean[2] * totalWeight - c[2] * selfWeight) / rest),
  ];
  return outlierFactor(outlierDeviation(c, ref));
}

export interface Texel {
  rgb: Rgb;
  /** 1 = photo colour, 0.8 = vertex colour only, 0 = outside the charts. */
  alpha: number;
}

export interface ComposeInput {
  /** Vertex colour from the TSDF. */
  base: Rgb;
  /** Mean vertex colour: what a black, never-photographed texel falls back to
   *  instead of staying a black hole. */
  fallback: Rgb;
  /** The texel lies inside a UV chart (the base pass rasterized it). */
  chartCovered: boolean;
  /** Consensus pass: weighted mean colour and whether any view saw it. */
  first: { rgb: Rgb; weight: number };
  /** Robust pass: weighted mean after outlier rejection (weight 0 = every
   *  view on the texel was rejected). */
  second: { rgb: Rgb; weight: number };
  /** Largest cos⁶ among the views that survived the robust pass. */
  raw: number;
  /** Number of photos that saw the texel at all. */
  views: number;
}

/** 1 where the texel was seen by a photo and its colour is (partly) taken
 *  from it: frontal enough, or observed several times (the grazing rule). */
export function photoAlpha(used: boolean, chartCovered: boolean, k: number) {
  if (!chartCovered) return 0;
  if (!used) return ALPHA_VERTEX;
  return k > 0.05 ? 1 : ALPHA_VERTEX;
}

/** Colour of one atlas texel from the two accumulation passes.
 *  - A texel any photo saw always keeps a photo colour; if the robust pass
 *    rejected every view (it can when the views disagree), the consensus
 *    colour is used rather than falling back to vertex colours.
 *  - Photo and vertex colour are blended by frontality, and, for grazing
 *    views, by how many photos agree: one grazing view is not trusted, several
 *    are.
 *  - A chart texel whose resulting colour is black (a TSDF region no colour
 *    ever reached, and no photo colour either) takes the mesh's mean colour,
 *    so the atlas has no black holes. */
export function composeTexel(i: ComposeInput): Texel {
  const survived = i.second.weight > 1e-6;
  const used = survived || i.first.weight > 1e-6 || i.views > 0;
  const photo = survived ? i.second.rgb : i.first.rgb;
  let k = 0;
  if (used) {
    const frontal = survived ? smoothstep(RAW_MIN, RAW_FULL, i.raw) : 0;
    // Not `max` of the two: a lone grazing view would then count fully
    // because the evidence ramp is a smoothstep too. Frontality lifts the
    // grazing weight towards 1 as the view gets more frontal.
    const evidence = GRAZING_EVIDENCE * smoothstep(EVIDENCE_LO, EVIDENCE_HI, i.views);
    k = frontal + (1 - frontal) * evidence;
  }
  let rgb = mix(i.base, photo, k);
  if (i.chartCovered && Math.max(rgb[0], rgb[1], rgb[2]) < 0.002) rgb = i.fallback;
  return { rgb, alpha: photoAlpha(used, i.chartCovered, k) };
}

/** One gutter dilation step: a filled texel keeps its colour; an empty one
 *  takes the mean of its filled neighbours. */
export function dilateTexel(
  self: { rgb: Rgb; filled: boolean },
  neighbours: readonly { rgb: Rgb; filled: boolean }[],
): { rgb: Rgb; filled: boolean } {
  if (self.filled) return self;
  let r = 0, g = 0, b = 0, n = 0;
  for (const q of neighbours) {
    if (!q.filled) continue;
    r += q.rgb[0];
    g += q.rgb[1];
    b += q.rgb[2];
    n++;
  }
  return n ? { rgb: [r / n, g / n, b / n], filled: true } : { rgb: self.rgb, filled: false };
}

/** Photo coverage over the mesh's texels (alpha 255 = photo, 204 = vertex). */
export function coverageFromRgba(rgba: Uint8ClampedArray | Uint8Array) {
  let photo = 0, mesh = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] === 255) photo++;
    if (rgba[i] >= 204) mesh++;
  }
  return mesh ? photo / mesh : 0;
}

/** A never-photographed vertex-colour region must not read as a black hole:
 *  use the mesh's mean colour, and if that is black too, a neutral grey. */
export function fallbackColour(mean: Rgb): Rgb {
  return Math.max(mean[0], mean[1], mean[2]) < 0.002 ? [0.5, 0.5, 0.5] : mean;
}
