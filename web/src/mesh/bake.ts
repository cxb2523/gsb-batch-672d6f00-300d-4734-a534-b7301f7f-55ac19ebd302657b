// Photo texture bake on WebGPU. Every texel of the UV atlas is a point on the
// mesh; its colour is a weighted mean of the photos that see it:
// - visible: the mesh rendered from the photo's camera, then a min-pool of
//   that depth (6 px): nothing nearer may lie close by, so colour from an arm
//   in front never bleeds onto the body behind it;
// - weight cos⁶ of the viewing angle (frontal views dominate), times a
//   feather that fades each photo out over the last 40 px of its subject
//   mask (seams between photos become gradients instead of steps);
// - robust: a second pass fades a view out, smoothly, as its brightness-
//   normalized colour departs from the leave-one-out consensus of the first
//   pass (reflections, a hand passing in front, a different exposure);
// - a texel seen by photos always takes a photo colour: if the robust pass
//   rejected every view (they disagree), the first pass's consensus is used
//   instead of falling back to the vertex colour, and a mesh texel whose
//   vertex colour is black (a TSDF region no colour reached) takes the mesh's
//   mean colour, so the atlas has no black holes;
// - texels only seen at grazing angles are blended towards the TSDF's vertex
//   colour unless several photos agree on them; chart borders are dilated so
//   filtering never reads the empty background.
//
// The per-texel rules and their constants live in bakeMath.ts (CPU mirror,
// tested in bake.test.ts); this file must keep the shaders in step with it.

import type { View } from "./colmap.ts";
import {
  EVIDENCE_HI,
  EVIDENCE_LO,
  FEATHER_PX,
  GRAZING_EVIDENCE,
  GUTTER,
  LUMA,
  MIN_OUTLIER_VIEWS,
  OCCLUDER_PX,
  OUTLIER,
  Q,
  RAW_FULL,
  RAW_MIN,
  coverageFromRgba,
} from "./bakeMath.ts";
import type { UvMesh } from "./uv.ts";

const COMMON = /* wgsl */ `
struct Cam {
  rot0: vec4f, rot1: vec4f, rot2: vec4f, trans: vec4f,
  intr: vec4f,      // fx, fy, cx, cy
  dims: vec4f,      // W, H, W/Q, H/Q
  params: vec4f,    // occlusion tolerance, near, far, has mask
  center: vec4f,    // camera centre (world)
};
@group(0) @binding(0) var<uniform> cam: Cam;
fn toCam(p: vec3f) -> vec3f {
  return vec3f(dot(cam.rot0.xyz, p), dot(cam.rot1.xyz, p), dot(cam.rot2.xyz, p)) + cam.trans.xyz;
}
struct VIn { @location(0) pos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) color: vec3f };
`;

const DEPTH = /* wgsl */ `${COMMON}
struct VOut { @builtin(position) clip: vec4f, @location(0) z: f32 };
@vertex fn vs(v: VIn) -> VOut {
  let c = toCam(v.pos);
  let near = cam.params.y; let far = cam.params.z;
  let px = cam.intr.x * c.x + cam.intr.z * c.z;   // pixel × z
  let py = cam.intr.y * c.y + cam.intr.w * c.z;
  var o: VOut;
  o.clip = vec4f(2.0 * px / cam.dims.x - c.z, c.z - 2.0 * py / cam.dims.y, far / (far - near) * (c.z - near), c.z);
  o.z = c.z;
  return o;
}
@fragment fn fs(i: VOut) -> @location(0) vec4f { return vec4f(i.z, 0.0, 0.0, 0.0); }
`;

const FILTER = /* wgsl */ `${COMMON}
@group(0) @binding(1) var depthTex: texture_2d<f32>;
@group(0) @binding(2) var maskTex: texture_2d<f32>;
@group(0) @binding(3) var<storage, read_write> tmp: array<f32>;
@group(0) @binding(4) var<storage, read_write> minDepth: array<f32>;
@group(0) @binding(5) var<storage, read_write> feather: array<f32>;
const R = ${OCCLUDER_PX}i;
const F = ${FEATHER_PX / Q}i;
fn depthAt(x: i32, y: i32) -> f32 {
  let z = textureLoad(depthTex, vec2i(x, y), 0).r;
  return select(1e30, z, z > 0.0);
}
@compute @workgroup_size(16, 16) fn minH(@builtin(global_invocation_id) g: vec3u) {
  let w = i32(cam.dims.x); let h = i32(cam.dims.y);
  let x = i32(g.x); let y = i32(g.y);
  if (x >= w || y >= h) { return; }
  var m = 1e30;
  for (var d = -R; d <= R; d++) { m = min(m, depthAt(clamp(x + d, 0, w - 1), y)); }
  tmp[y * w + x] = m;
}
@compute @workgroup_size(16, 16) fn minV(@builtin(global_invocation_id) g: vec3u) {
  let w = i32(cam.dims.x); let h = i32(cam.dims.y);
  let x = i32(g.x); let y = i32(g.y);
  if (x >= w || y >= h) { return; }
  var m = 1e30;
  for (var d = -R; d <= R; d++) { m = min(m, tmp[clamp(y + d, 0, h - 1) * w + x]); }
  minDepth[y * w + x] = m;
}
// subject (mask on, mesh hit) at ¼ resolution
fn inside(x: i32, y: i32) -> bool {
  let w = i32(cam.dims.z); let h = i32(cam.dims.w);
  if (x < 0 || y < 0 || x >= w || y >= h) { return false; }
  let p = vec2i(x * ${Q} + ${Q / 2}, y * ${Q} + ${Q / 2});
  let hit = textureLoad(depthTex, p, 0).r > 0.0;
  let m = select(1.0, textureLoad(maskTex, p, 0).r, cam.params.w > 0.5);
  return hit && m > 0.5;
}
// exact distance to the outside, capped at F: horizontal then vertical pass
@compute @workgroup_size(16, 16) fn edtH(@builtin(global_invocation_id) g: vec3u) {
  let w = i32(cam.dims.z); let h = i32(cam.dims.w);
  let x = i32(g.x); let y = i32(g.y);
  if (x >= w || y >= h) { return; }
  var best = f32(F + 1);
  for (var d = -F; d <= F; d++) { if (!inside(x + d, y)) { best = min(best, abs(f32(d))); } }
  tmp[y * w + x] = best;
}
@compute @workgroup_size(16, 16) fn edtV(@builtin(global_invocation_id) g: vec3u) {
  let w = i32(cam.dims.z); let h = i32(cam.dims.w);
  let x = i32(g.x); let y = i32(g.y);
  if (x >= w || y >= h) { return; }
  var best = 1e9;
  for (var d = -F; d <= F; d++) {
    let yy = y + d;
    let gx = select(0.0, tmp[clamp(yy, 0, h - 1) * w + x], yy >= 0 && yy < h);
    best = min(best, gx * gx + f32(d * d));
  }
  feather[y * w + x] = min(sqrt(best), f32(F)) / f32(F);
}
`;

const TEXEL = /* wgsl */ `${COMMON}
@group(0) @binding(1) var photo: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var<storage, read> minDepth: array<f32>;
@group(0) @binding(4) var<storage, read> feather: array<f32>;
@group(0) @binding(5) var meanTex: texture_2d<f32>;
@group(0) @binding(6) var countTex: texture_2d<f32>;
struct VOut { @builtin(position) clip: vec4f, @location(0) p: vec3f, @location(1) n: vec3f, @location(2) color: vec3f };
@vertex fn vs(v: VIn) -> VOut {
  var o: VOut;
  o.clip = vec4f(v.uv.x * 2.0 - 1.0, 1.0 - v.uv.y * 2.0, 0.5, 1.0);
  o.p = v.pos; o.n = v.normal; o.color = v.color;
  return o;
}
struct Seen { ok: bool, rgb: vec3f, raw: f32, w: f32 };
fn look(p: vec3f, n: vec3f) -> Seen {
  var s: Seen; s.ok = false;
  let c = toCam(p);
  if (c.z <= 0.0) { return s; }
  let u = cam.intr.x * c.x / c.z + cam.intr.z;
  let v = cam.intr.y * c.y / c.z + cam.intr.w;
  if (u < 0.0 || v < 0.0 || u >= cam.dims.x || v >= cam.dims.y) { return s; }
  let ix = u32(u); let iy = u32(v);
  let zmin = minDepth[iy * u32(cam.dims.x) + ix];
  if (zmin > 1e29 || c.z - zmin > cam.params.x) { return s; }
  let f = feather[min(iy / ${Q}u, u32(cam.dims.w) - 1u) * u32(cam.dims.z) + min(ix / ${Q}u, u32(cam.dims.z) - 1u)];
  if (f <= 0.0) { return s; }
  let cosv = dot(normalize(n), normalize(cam.center.xyz - p));
  if (cosv <= 0.0) { return s; }
  let c2 = cosv * cosv;
  s.raw = c2 * c2 * c2;
  s.w = s.raw * max(smoothstep(0.0, 1.0, f), 1e-3);
  s.rgb = textureSampleLevel(photo, samp, vec2f(u / cam.dims.x, v / cam.dims.y), 0.0).rgb;
  s.ok = true;
  return s;
}
fn luma(c: vec3f) -> f32 { return max(dot(c, vec3f(${LUMA.join(", ")} )), 1e-3); }
// Difference after matching overall brightness: exposure differences between
// photos are not outliers; a colour cast (reflection, occluder, wrong material)
// is. Euclidean over √3 keeps the value on a 0–1 scale.
fn deviation(c: vec3f, ref: vec3f) -> f32 {
  let s = luma(ref) / luma(c);
  return length(c * s - ref) / sqrt(3.0);
}
struct Out { @location(0) acc: vec4f, @location(1) extra: vec4f };
@fragment fn first(i: VOut) -> Out {
  let s = look(i.p, i.n);
  if (!s.ok) { discard; }
  return Out(vec4f(s.rgb * s.w, s.w), vec4f(1.0, 0.0, 0.0, 0.0));
}
@fragment fn second(i: VOut) -> Out {
  let s = look(i.p, i.n);
  if (!s.ok) { discard; }
  let t = vec2i(i.clip.xy);
  let m = textureLoad(meanTex, t, 0);
  let views = textureLoad(countTex, t, 0).r;
  var f = 1.0;
  // Reference without this view: a lone bad view must not drag the consensus
  // towards itself and get the good views rejected instead.
  if (views >= ${MIN_OUTLIER_VIEWS}.0) {
    let total = m.a;
    let rest = total - s.w;
    if (rest > max(0.05 * total, 1e-6)) {
      let ref = clamp((m.rgb * total - s.rgb * s.w) / rest, vec3f(0.0), vec3f(1.0));
      f = 1.0 - smoothstep(${OUTLIER}, ${2 * OUTLIER}, deviation(s.rgb, ref));
    }
  }
  if (f <= 0.0) { discard; }
  // Fading the weight (not a hard cut) keeps the boundary between accepted
  // and rejected views a gradient. Only a view that materially survives counts
  // as frontal evidence, so a nearly-rejected view cannot lift a texel to a
  // full photo colour on its own.
  return Out(vec4f(s.rgb * s.w * f, s.w * f), vec4f(select(0.0, s.raw, f >= 0.5), 0.0, 0.0, 0.0));
}
@fragment fn base(i: VOut) -> @location(0) vec4f { return vec4f(i.color, 1.0); }
`;

// First pass → consensus mean. Its alpha channel keeps the total weight, so a
// texel whose views the robust pass rejects can still be coloured from the
// consensus (never from vertex colours).
const MEAN = /* wgsl */ `
@group(0) @binding(0) var acc: texture_2d<f32>;
@group(0) @binding(1) var meanOut: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(16, 16) fn mean(@builtin(global_invocation_id) g: vec3u) {
  let t = vec2i(g.xy);
  if (any(g.xy >= textureDimensions(acc))) { return; }
  let a = textureLoad(acc, t, 0);
  textureStore(meanOut, t, vec4f(a.rgb / max(a.a, 1e-8), min(a.a, 60000.0)));
}
`;

const COMPOSE = /* wgsl */ `
@group(0) @binding(0) var acc: texture_2d<f32>;      // robust sums (rgb×W, W)
@group(0) @binding(1) var extra: texture_2d<f32>;    // largest cos⁶ of the surviving views
@group(0) @binding(2) var base: texture_2d<f32>;     // vertex colour, a = 1 inside a chart
@group(0) @binding(3) var mean: texture_2d<f32>;     // first pass: rgb, alpha = total weight
@group(0) @binding(4) var count: texture_2d<f32>;    // number of views that saw the texel
@group(0) @binding(5) var dst: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(6) var<uniform> fallback: vec4f;  // mesh mean colour (x, y, z)
// alpha: 1 photo colour, 0.8 vertex colour only, 0 empty
@compute @workgroup_size(16, 16) fn compose(@builtin(global_invocation_id) g: vec3u) {
  let t = vec2i(g.xy);
  if (any(g.xy >= textureDimensions(acc))) { return; }
  let a = textureLoad(acc, t, 0);
  let m = textureLoad(mean, t, 0);
  let b = textureLoad(base, t, 0);
  let stayed = a.a > 0.0;
  let seen = m.a > 0.0;
  let raw = textureLoad(extra, t, 0).r;
  let views = textureLoad(count, t, 0).r;
  // Every view on the texel was rejected: use the consensus rather than the
  // vertex colour; a black vertex colour is too weak to stand in for it.
  var photo = m.rgb;
  if (stayed) { photo = a.rgb / max(a.a, 1e-8); }
  let frontal = select(0.0, smoothstep(${RAW_MIN}, ${RAW_FULL}, raw), stayed);
  // A grazing view alone is not trusted with the texel's colour; the more
  // photos agree on it, the more of their colour is used. Frontality lifts
  // that grazing weight towards 1 as the view becomes more frontal.
  let evidence = ${GRAZING_EVIDENCE} * smoothstep(${EVIDENCE_LO}, ${EVIDENCE_HI}, views);
  let k = select(0.0, frontal + (1.0 - frontal) * evidence, seen);
  var rgb = mix(b.rgb, photo, k);
  if (b.a > 0.0 && max(rgb.r, max(rgb.g, rgb.b)) < 0.002) { rgb = fallback.rgb; }
  let alpha = select(0.0, select(0.8, 1.0, seen && k > 0.05), b.a > 0.0);
  textureStore(dst, t, vec4f(rgb, alpha));
}
`;

const DILATE = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba8unorm, write>;
@compute @workgroup_size(16, 16) fn dilate(@builtin(global_invocation_id) g: vec3u) {
  let t = vec2i(g.xy);
  let size = vec2i(textureDimensions(src));
  if (any(t >= size)) { return; }
  let c = textureLoad(src, t, 0);
  if (c.a > 0.0) { textureStore(dst, t, c); return; }
  var sum = vec3f(0.0); var n = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let q = clamp(t + vec2i(dx, dy), vec2i(0), size - 1);
      let s = textureLoad(src, q, 0);
      if (s.a > 0.0) { sum += s.rgb; n += 1.0; }
    }
  }
  textureStore(dst, t, select(vec4f(0.0), vec4f(sum / max(n, 1.0), 0.5), n > 0.0));
}
`;

export interface BakeStats {
  size: number;
  /** Share of the mesh's texels coloured from photos (the rest: vertex colour). */
  photoCoverage: number;
}

const VERTEX_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: 44,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "float32x3" },
    { shaderLocation: 2, offset: 24, format: "float32x2" },
    { shaderLocation: 3, offset: 32, format: "float32x3" },
  ],
};

/** Bakes the photos into the atlas of `mesh`: `photo(view)` for every view in
 *  pass 0 (consensus) and pass 1 (robust), then `finish`. */
export class TextureBaker {
  private d: GPUDevice;
  private size: number;
  private tolerance: number;
  private vertices: GPUBuffer;
  private indices: GPUBuffer;
  private count: number;
  private camBuf: GPUBuffer;
  private depthPipe: GPURenderPipeline;
  private filter: Record<"minH" | "minV" | "edtH" | "edtV", GPUComputePipeline>;
  private filterLayout: GPUBindGroupLayout;
  private texelLayout: GPUBindGroupLayout;
  private texelPipes: GPURenderPipeline[];
  private basePipe: GPURenderPipeline;
  private meanPipe: GPUComputePipeline;
  private meanLayout: GPUBindGroupLayout;
  private composePipe: GPUComputePipeline;
  private composeLayout: GPUBindGroupLayout;
  private dilatePipe: GPUComputePipeline;
  private dilateLayout: GPUBindGroupLayout;
  private sampler: GPUSampler;
  private acc: GPUTexture;
  private extra: GPUTexture;
  private mean: GPUTexture;
  private count0: GPUTexture;
  private baseTex: GPUTexture;
  private fallbackBuf: GPUBuffer;
  private bounds: { center: number[]; radius: number };
  private frame: {
    w: number;
    h: number;
    depth: GPUTexture;
    zbuf: GPUTexture;
    tmp: GPUBuffer;
    minDepth: GPUBuffer;
    feather: GPUBuffer;
  } | null = null;
  private pass = 0;
  private frameTextures: GPUTexture[] = [];

  constructor(device: GPUDevice, mesh: UvMesh, size: number, tolerance: number) {
    const d = (this.d = device);
    this.size = size;
    this.tolerance = tolerance;
    const n = mesh.positions.length / 3;
    const vtx = new Float32Array(11 * n);
    for (let i = 0; i < n; i++) {
      vtx.set(mesh.positions.subarray(3 * i, 3 * i + 3), 11 * i);
      vtx.set(mesh.normals.subarray(3 * i, 3 * i + 3), 11 * i + 3);
      vtx.set(mesh.uvs.subarray(2 * i, 2 * i + 2), 11 * i + 6);
      vtx.set(mesh.colors.subarray(3 * i, 3 * i + 3), 11 * i + 8);
    }
    this.vertices = d.createBuffer({ size: vtx.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(this.vertices, 0, vtx);
    this.indices = d.createBuffer({ size: mesh.indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(this.indices, 0, mesh.indices as BufferSource);
    this.count = mesh.indices.length;
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    let sum = [0, 0, 0], used = 0;
    for (let i = 0; i < mesh.positions.length; i++) {
      lo[i % 3] = Math.min(lo[i % 3], mesh.positions[i]);
      hi[i % 3] = Math.max(hi[i % 3], mesh.positions[i]);
    }
    // Mean vertex colour: the base of a chart texel whose colour is black
    // (a TSDF region no photo's colour reached) gets this instead of a hole.
    for (let v = 0; v < n; v++) {
      const c = [mesh.colors[3 * v], mesh.colors[3 * v + 1], mesh.colors[3 * v + 2]];
      if (Math.max(c[0], c[1], c[2]) < 0.002) continue;
      for (let k = 0; k < 3; k++) sum[k] += c[k];
      used++;
    }
    const mean = used ? sum.map((x) => x / used) : [0.5, 0.5, 0.5];
    this.bounds = { center: lo.map((x, k) => (x + hi[k]) / 2), radius: Math.hypot(...hi.map((x, k) => x - lo[k])) / 2 };
    this.camBuf = d.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.sampler = d.createSampler({ magFilter: "linear", minFilter: "linear" });

    const VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const depthModule = d.createShaderModule({ code: DEPTH });
    const camOnly = d.createBindGroupLayout({ entries: [{ binding: 0, visibility: VF, buffer: {} }] });
    this.depthPipe = d.createRenderPipeline({
      layout: d.createPipelineLayout({ bindGroupLayouts: [camOnly] }),
      vertex: { module: depthModule, entryPoint: "vs", buffers: [VERTEX_LAYOUT] },
      fragment: { module: depthModule, entryPoint: "fs", targets: [{ format: "r32float" }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
    });

    const C = GPUShaderStage.COMPUTE;
    this.filterLayout = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: C, buffer: {} },
        { binding: 1, visibility: C, texture: { sampleType: "unfilterable-float" } },
        { binding: 2, visibility: C, texture: { sampleType: "float" } },
        ...[3, 4, 5].map((binding) => ({ binding, visibility: C, buffer: { type: "storage" as const } })),
      ],
    });
    const filterModule = d.createShaderModule({ code: FILTER });
    const fl = d.createPipelineLayout({ bindGroupLayouts: [this.filterLayout] });
    this.filter = Object.fromEntries(
      (["minH", "minV", "edtH", "edtV"] as const).map((e) => [e, d.createComputePipeline({ layout: fl, compute: { module: filterModule, entryPoint: e } })]),
    ) as TextureBaker["filter"];

    this.texelLayout = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: VF, buffer: {} },
        { binding: 1, visibility: VF, texture: { sampleType: "float" } },
        { binding: 2, visibility: VF, sampler: {} },
        { binding: 3, visibility: VF, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: VF, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: VF, texture: { sampleType: "unfilterable-float" } },
        { binding: 6, visibility: VF, texture: { sampleType: "unfilterable-float" } },
      ],
    });
    const texelModule = d.createShaderModule({ code: TEXEL });
    const tl = d.createPipelineLayout({ bindGroupLayouts: [this.texelLayout] });
    const add: GPUBlendState = { color: { operation: "add", srcFactor: "one", dstFactor: "one" }, alpha: { operation: "add", srcFactor: "one", dstFactor: "one" } };
    const max: GPUBlendState = { color: { operation: "max", srcFactor: "one", dstFactor: "one" }, alpha: { operation: "max", srcFactor: "one", dstFactor: "one" } };
    this.texelPipes = (["first", "second"] as const).map((entryPoint, k) =>
      d.createRenderPipeline({
        layout: tl,
        vertex: { module: texelModule, entryPoint: "vs", buffers: [VERTEX_LAYOUT] },
        fragment: {
          module: texelModule,
          entryPoint,
          targets: [
            { format: "rgba16float", blend: add },
            { format: "r16float", blend: k ? max : add },
          ],
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
      }),
    );
    this.basePipe = d.createRenderPipeline({
      layout: tl,
      vertex: { module: texelModule, entryPoint: "vs", buffers: [VERTEX_LAYOUT] },
      fragment: { module: texelModule, entryPoint: "base", targets: [{ format: "rgba8unorm" }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
    });

    // Resolve: separate layouts, as the same texture cannot be a writable
    // storage and a sampled binding in one bind group.
    this.meanLayout = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: C, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: C, storageTexture: { access: "write-only", format: "rgba16float" } },
      ],
    });
    this.meanPipe = d.createComputePipeline({
      layout: d.createPipelineLayout({ bindGroupLayouts: [this.meanLayout] }),
      compute: { module: d.createShaderModule({ code: MEAN }), entryPoint: "mean" },
    });
    this.composeLayout = d.createBindGroupLayout({
      entries: [
        ...[0, 1, 2, 3, 4].map((binding) => ({ binding, visibility: C, texture: { sampleType: "unfilterable-float" as const } })),
        { binding: 5, visibility: C, storageTexture: { access: "write-only", format: "rgba8unorm" } },
        { binding: 6, visibility: C, buffer: { type: "uniform" } },
      ],
    });
    this.composePipe = d.createComputePipeline({
      layout: d.createPipelineLayout({ bindGroupLayouts: [this.composeLayout] }),
      compute: { module: d.createShaderModule({ code: COMPOSE }), entryPoint: "compose" },
    });
    this.dilateLayout = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: C, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: C, storageTexture: { access: "write-only", format: "rgba8unorm" } },
      ],
    });
    this.dilatePipe = d.createComputePipeline({
      layout: d.createPipelineLayout({ bindGroupLayouts: [this.dilateLayout] }),
      compute: { module: d.createShaderModule({ code: DILATE }), entryPoint: "dilate" },
    });

    const T = GPUTextureUsage;
    const tex = (format: GPUTextureFormat, usage: number) => d.createTexture({ size: [size, size], format, usage });
    this.acc = tex("rgba16float", T.RENDER_ATTACHMENT | T.TEXTURE_BINDING);
    this.extra = tex("r16float", T.RENDER_ATTACHMENT | T.TEXTURE_BINDING);
    this.count0 = tex("r16float", T.RENDER_ATTACHMENT | T.TEXTURE_BINDING);
    this.mean = tex("rgba16float", T.STORAGE_BINDING | T.TEXTURE_BINDING);
    this.baseTex = tex("rgba8unorm", T.RENDER_ATTACHMENT | T.TEXTURE_BINDING);
    this.fallbackBuf = d.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(this.fallbackBuf, 0, new Float32Array([mean[0], mean[1], mean[2], 1]));

    // vertex colours under everything, and empty pass-0 targets
    const enc = d.createCommandEncoder();
    const bg = this.texelBindGroup(null, null);
    const rp = enc.beginRenderPass({ colorAttachments: [{ view: this.baseTex.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }] });
    rp.setPipeline(this.basePipe);
    rp.setBindGroup(0, bg);
    this.draw(rp);
    rp.end();
    this.clearAccumulators(enc, this.count0);
    d.queue.submit([enc.finish()]);
  }

  private draw(rp: GPURenderPassEncoder) {
    rp.setVertexBuffer(0, this.vertices);
    rp.setIndexBuffer(this.indices, "uint32");
    rp.drawIndexed(this.count);
  }

  private clearAccumulators(enc: GPUCommandEncoder, second: GPUTexture) {
    enc
      .beginRenderPass({
        colorAttachments: [this.acc, second].map((t) => ({ view: t.createView(), loadOp: "clear" as const, storeOp: "store" as const, clearValue: [0, 0, 0, 0] })),
      })
      .end();
  }

  // Placeholders for a bind group that is not fully used (the base pass only
  // writes vertex colours). Created once: a per-photo placeholder would leak
  // one texture and two buffers per photo.
  private dummyTex: GPUTexture | null = null;
  private dummyBuf: GPUBuffer | null = null;
  private placeholderTex: GPUTexture | null = null;

  /** Bind group of the texel passes; without a frame, placeholders. */
  private texelBindGroup(photo: GPUTexture | null, f: TextureBaker["frame"]) {
    const d = this.d;
    this.dummyTex ??= d.createTexture({ size: [1, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING });
    this.dummyBuf ??= d.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
    this.placeholderTex ??= d.createTexture({ size: [1, 1], format: "r16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    return d.createBindGroup({
      layout: this.texelLayout,
      entries: [
        { binding: 0, resource: { buffer: this.camBuf } },
        { binding: 1, resource: (photo ?? this.dummyTex).createView() },
        { binding: 2, resource: this.sampler },
        { binding: 3, resource: { buffer: f?.minDepth ?? this.dummyBuf } },
        { binding: 4, resource: { buffer: f?.feather ?? this.dummyBuf } },
        // The first pass draws into count0, so it can't read it at the same time.
        { binding: 5, resource: this.mean.createView() },
        { binding: 6, resource: (f && !this.pass ? this.placeholderTex : this.count0).createView() },
      ],
    });
  }

  /** Rebuilds the per-frame textures/buffers when the photo size changes, so
   *  a mixed-resolution batch never reads the previous frame's data; the old
   *  set is destroyed right away (in-flight commands keep their own reference). */
  private frameFor(w: number, h: number) {
    if (this.frame && this.frame.w === w && this.frame.h === h) return this.frame;
    this.releaseFrame();
    const d = this.d, T = GPUTextureUsage;
    const qw = Math.ceil(w / Q), qh = Math.ceil(h / Q);
    const buf = (n: number) => d.createBuffer({ size: 4 * n, usage: GPUBufferUsage.STORAGE });
    this.frame = {
      w,
      h,
      depth: d.createTexture({ size: [w, h], format: "r32float", usage: T.RENDER_ATTACHMENT | T.TEXTURE_BINDING }),
      zbuf: d.createTexture({ size: [w, h], format: "depth32float", usage: T.RENDER_ATTACHMENT }),
      tmp: buf(w * h),
      minDepth: buf(w * h),
      feather: buf(qw * qh),
    };
    return this.frame;
  }

  private releaseFrame() {
    if (!this.frame) return;
    for (const r of [this.frame.depth, this.frame.zbuf, this.frame.tmp, this.frame.minDepth, this.frame.feather]) r.destroy();
    this.frame = null;
  }

  /** Switches from the consensus pass to the robust one. Calling it again is
   *  a no-op: the consensus must be computed from the first pass's sums, not
   *  from the robust ones. */
  startSecondPass() {
    if (this.pass) return;
    const enc = this.d.createCommandEncoder();
    const cp = enc.beginComputePass();
    cp.setPipeline(this.meanPipe);
    cp.setBindGroup(
      0,
      this.d.createBindGroup({
        layout: this.meanLayout,
        entries: [
          { binding: 0, resource: this.acc.createView() },
          { binding: 1, resource: this.mean.createView() },
        ],
      }),
    );
    cp.dispatchWorkgroups(Math.ceil(this.size / 16), Math.ceil(this.size / 16));
    cp.end();
    this.clearAccumulators(enc, this.extra);
    this.d.queue.submit([enc.finish()]);
    this.pass = 1;
  }

  private scratchTex: GPUTexture[] = [];
  private scratch(i: number) {
    if (!this.scratchTex[i])
      this.scratchTex[i] = this.d.createTexture({
        size: [this.size, this.size],
        format: "rgba8unorm",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });
    return this.scratchTex[i];
  }

  private composeBindGroup(dst: GPUTexture) {
    return this.d.createBindGroup({
      layout: this.composeLayout,
      entries: [
        { binding: 0, resource: this.acc.createView() },
        { binding: 1, resource: this.extra.createView() },
        { binding: 2, resource: this.baseTex.createView() },
        { binding: 3, resource: this.mean.createView() },
        { binding: 4, resource: this.count0.createView() },
        { binding: 5, resource: dst.createView() },
        { binding: 6, resource: { buffer: this.fallbackBuf } },
      ],
    });
  }

  private dilateBindGroup(src: GPUTexture, dst: GPUTexture) {
    return this.d.createBindGroup({
      layout: this.dilateLayout,
      entries: [
        { binding: 0, resource: src.createView() },
        { binding: 1, resource: dst.createView() },
      ],
    });
  }

  /** Adds one photo (and its subject mask, if any) seen from `v`. The bitmap
   *  may have any resolution: the intrinsics are scaled per axis to the size
   *  actually uploaded, so a batch that mixes sizes stays consistent. */
  photo(v: View, photo: ImageBitmap, mask: ImageBitmap | null) {
    const d = this.d;
    const w = photo.width, h = photo.height;
    if (!(w > 0 && h > 0)) throw new Error(`photo ${v.name} has an empty size`);
    if (!(v.width > 0 && v.height > 0)) throw new Error(`camera of ${v.name} has no usable intrinsics`);
    const limit = d.limits.maxTextureDimension2D;
    if (w > limit || h > limit) throw new Error(`photo ${v.name} is ${w}×${h}, over this GPU's ${limit} px texture limit`);
    if (mask && (mask.width !== w || mask.height !== h))
      throw new Error(`mask of ${v.name} is ${mask.width}×${mask.height}, the photo ${w}×${h}`);
    const f = this.frameFor(w, h);
    const T = GPUTextureUsage;
    const upload = (bmp: ImageBitmap) => {
      const t = d.createTexture({ size: [w, h], format: "rgba8unorm", usage: T.TEXTURE_BINDING | T.COPY_DST | T.RENDER_ATTACHMENT });
      // Track it before copying: a failed copy must not leak the texture.
      this.frameTextures.push(t);
      d.queue.copyExternalImageToTexture({ source: bmp }, { texture: t }, [w, h]);
      return t;
    };
    try {
      const photoTex = upload(photo);
      const maskTex = mask ? upload(mask) : photoTex;
      // camera: distance range from the mesh's bounding sphere
      const { R, t } = v;
      const centre = [0, 1, 2].map((k) => -(R[k] * t[0] + R[3 + k] * t[1] + R[6 + k] * t[2]));
      const dist = Math.hypot(...centre.map((x, k) => x - this.bounds.center[k]));
      const near = Math.max(dist - this.bounds.radius * 1.1, this.bounds.radius * 1e-3), far = dist + this.bounds.radius * 1.1;
      // Per-axis scale from the camera's recorded size to the uploaded bitmap:
      // photos of the same orbit may have been resized differently (or the
      // batch may mix resolutions), and the projection must follow the pixels
      // that were actually uploaded.
      const sx = w / v.width, sy = h / v.height;
      const cam = new Float32Array(32);
      cam.set([R[0], R[1], R[2], 0, R[3], R[4], R[5], 0, R[6], R[7], R[8], 0, t[0], t[1], t[2], 0]);
      cam.set([v.fx * sx, v.fy * sy, v.cx * sx, v.cy * sy, w, h, Math.ceil(w / Q), Math.ceil(h / Q)], 16);
      cam.set([this.tolerance, near, far, mask ? 1 : 0, ...centre, 1], 24);
      d.queue.writeBuffer(this.camBuf, 0, cam);

      const enc = d.createCommandEncoder();
      // depth of the mesh from this camera
      const camGroup = d.createBindGroup({ layout: this.depthPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: this.camBuf } }] });
      const rp = enc.beginRenderPass({
        colorAttachments: [{ view: f.depth.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
        depthStencilAttachment: { view: f.zbuf.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1 },
      });
      rp.setPipeline(this.depthPipe);
      rp.setBindGroup(0, camGroup);
      this.draw(rp);
      rp.end();
      // min-pool of the depth and feather of the subject
      const fg = d.createBindGroup({
        layout: this.filterLayout,
        entries: [
          { binding: 0, resource: { buffer: this.camBuf } },
          { binding: 1, resource: f.depth.createView() },
          { binding: 2, resource: maskTex.createView() },
          { binding: 3, resource: { buffer: f.tmp } },
          { binding: 4, resource: { buffer: f.minDepth } },
          { binding: 5, resource: { buffer: f.feather } },
        ],
      });
      for (const e of ["minH", "minV", "edtH", "edtV"] as const) {
        const cp = enc.beginComputePass();
        cp.setPipeline(this.filter[e]);
        cp.setBindGroup(0, fg);
        const [gw, gh] = e.startsWith("edt") ? [Math.ceil(w / Q), Math.ceil(h / Q)] : [w, h];
        cp.dispatchWorkgroups(Math.ceil(gw / 16), Math.ceil(gh / 16));
        cp.end();
      }
      // texels
      const tp = enc.beginRenderPass({
        colorAttachments: [this.acc, this.pass ? this.extra : this.count0].map((tex) => ({ view: tex.createView(), loadOp: "load" as const, storeOp: "store" as const })),
      });
      tp.setPipeline(this.texelPipes[this.pass]);
      tp.setBindGroup(0, this.texelBindGroup(photoTex, f));
      this.draw(tp);
      tp.end();
      d.queue.submit([enc.finish()]);
    } finally {
      // The uploads are only needed by the commands just submitted (a failed
      // encode must not leave them behind for the rest of the bake).
      for (const tex of this.frameTextures.splice(0)) tex.destroy();
    }
  }

  /** Composes photo and vertex colours, fills the gutters and reads the
   *  texture back as RGBA bytes. */
  async finish(): Promise<{ rgba: Uint8ClampedArray; stats: BakeStats }> {
    const d = this.d, size = this.size;
    // Without the robust pass, the consensus sums would be read as the result;
    // compute the mean first so the atlas is composed the same way.
    if (!this.pass) this.startSecondPass();
    const enc = d.createCommandEncoder();
    const groups = Math.ceil(size / 16);
    let cp = enc.beginComputePass();
    cp.setPipeline(this.composePipe);
    cp.setBindGroup(0, this.composeBindGroup(this.scratch(0)));
    cp.dispatchWorkgroups(groups, groups);
    cp.end();
    let cur = 0;
    for (let i = 0; i < GUTTER; i++) {
      cp = enc.beginComputePass();
      cp.setPipeline(this.dilatePipe);
      cp.setBindGroup(0, this.dilateBindGroup(this.scratch(cur), this.scratch(1 - cur)));
      cp.dispatchWorkgroups(groups, groups);
      cp.end();
      cur = 1 - cur;
    }
    const out = d.createBuffer({ size: size * size * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    enc.copyTextureToBuffer({ texture: this.scratch(cur) }, { buffer: out, bytesPerRow: size * 4 }, [size, size]);
    d.queue.submit([enc.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const rgba = new Uint8ClampedArray(out.getMappedRange().slice(0));
    out.unmap();
    out.destroy();
    const photoCoverage = coverageFromRgba(rgba);
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    return { rgba, stats: { size, photoCoverage } };
  }

  destroy() {
    this.releaseFrame();
    for (const tex of this.frameTextures.splice(0)) tex.destroy();
    for (const r of [
      this.vertices,
      this.indices,
      this.camBuf,
      this.acc,
      this.extra,
      this.mean,
      this.count0,
      this.baseTex,
      this.fallbackBuf,
      ...this.scratchTex,
      this.dummyTex,
      this.dummyBuf,
      this.placeholderTex,
    ]) r?.destroy();
    this.scratchTex.length = 0;
  }
}
