// pnpm test:web
// TextureBaker's resource lifecycle on a stub GPUDevice (no WebGPU in Node):
// - consecutive bakes must not keep per-photo textures or buffers alive
//   (memory must not grow with the number of photos);
// - a batch that mixes photo sizes must rebuild the per-frame set, never read
//   the previous size, and must not crash;
// - destroy() must release everything that is still alive.
import assert from "node:assert/strict";
import { test } from "node:test";

// The WebGPU usage enums are runtime globals in the browser; bake.ts reads them
// when a baker is constructed.
const enums: Record<string, Record<string, number>> = {
  GPUBufferUsage: { MAP_READ: 1, COPY_SRC: 2, COPY_DST: 4, INDEX: 8, VERTEX: 16, UNIFORM: 32, STORAGE: 64, INDIRECT: 128 },
  GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  GPUMapMode: { READ: 1, WRITE: 2 },
};
for (const [name, value] of Object.entries(enums)) (globalThis as Record<string, unknown>)[name] = value;

/** Live GPU resources created through the stub. */
class Registry {
  liveTextures = 0;
  liveBuffers = 0;
  textures: FakeTexture[] = [];
  buffers: FakeBuffer[] = [];
  frames: number[] = [];
  texture(w: number, h: number, format: string, usage: number) {
    const t = new FakeTexture(this, w, h, format, usage);
    this.liveTextures++;
    this.textures.push(t);
    return t;
  }
  buffer(size: number, usage: number) {
    const b = new FakeBuffer(this, size, usage);
    this.liveBuffers++;
    this.buffers.push(b);
    return b;
  }
}

class FakeTexture {
  destroyed = false;
  width: number;
  height: number;
  format: string;
  usage: number;
  private r: Registry;
  constructor(r: Registry, width: number, height: number, format: string, usage: number) {
    this.r = r;
    this.width = width;
    this.height = height;
    this.format = format;
    this.usage = usage;
  }
  createView() {
    return { texture: this };
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.r.liveTextures--;
  }
}

class FakeBuffer {
  destroyed = false;
  size: number;
  usage: number;
  private r: Registry;
  constructor(r: Registry, size: number, usage: number) {
    this.r = r;
    this.size = size;
    this.usage = usage;
  }
  async mapAsync() {
    // a readback buffer hands back the bytes it allocated
    return undefined;
  }
  getMappedRange() {
    return new ArrayBuffer(this.size);
  }
  unmap() {}
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.r.liveBuffers--;
  }
}

function stubDevice(r: Registry) {
  const pass = () => ({
    setPipeline() {},
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    drawIndexed() {},
    dispatchWorkgroups() {},
    end() {},
  });
  const encoder = {
    beginRenderPass: () => pass(),
    beginComputePass: () => pass(),
    copyBufferToBuffer() {},
    copyTextureToBuffer() {},
    finish: () => ({ kind: "commands" }),
  };
  const buffer = (d: { size: number; usage?: number }) => r.buffer(d.size, d.usage ?? 0);
  const device = {
    limits: { maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 1 << 28 },
    createTexture: (d: { size: number[]; format: string; usage: number }) =>
      r.texture(d.size[0], d.size[1] ?? d.size[0], d.format, d.usage),
    createBuffer: buffer,
    createSampler: () => ({ kind: "sampler" }),
    createShaderModule: () => ({ kind: "module" }),
    createBindGroupLayout: () => ({ kind: "bgl" }),
    createPipelineLayout: () => ({ kind: "pl" }),
    createRenderPipeline: (d: { layout: unknown }) => ({ kind: "rp", getBindGroupLayout: () => ({ kind: "bgl" }), ...d }),
    createComputePipeline: () => ({ kind: "cp" }),
    createBindGroup: () => ({ kind: "bg" }),
    createCommandEncoder: () => ({ ...encoder, finish: () => ({ kind: "commands" }) }),
    queue: {
      writeBuffer() {},
      copyExternalImageToTexture() {},
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  };
  return device;
}

function fakeMesh(n: number) {
  // a small closed triangle fan is enough: the stub never rasterizes
  const positions = new Float32Array(3 * n), normals = new Float32Array(3 * n);
  const colors = new Float32Array(3 * n), uvs = new Float32Array(2 * n);
  for (let i = 0; i < n; i++) {
    positions.set([i * 0.1, 0, 0], 3 * i);
    normals.set([0, 0, 1], 3 * i);
    colors.set([0.4, 0.3, 0.25], 3 * i);
    uvs.set([(i % 4) / 8, Math.floor(i / 4) / 8], 2 * i);
  }
  return { positions, normals, colors, uvs, indices: Uint32Array.from({ length: 3 * Math.floor(n / 3) }, (_, i) => i % n) };
}

const bitmap = (w: number, h: number) => ({ width: w, height: h, close() {} }) as unknown as ImageBitmap;

/** A camera pose looking down −z at the mesh from 2 units out. */
function view(width: number, height: number) {
  return {
    name: "v",
    width,
    height,
    fx: width * 0.9,
    fy: height * 0.9,
    cx: width / 2,
    cy: height / 2,
    R: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
    t: new Float64Array([0, 0, 2]),
    q: [1, 0, 0, 0] as [number, number, number, number],
  };
}

async function bakeOnce(r: Registry, device: ReturnType<typeof stubDevice>, sizes: [number, number][]) {
  const { TextureBaker } = await import("./bake.ts");
  const baker = new TextureBaker(device, fakeMesh(12), 64, 0.01);
  for (const [w, h] of sizes) baker.photo(view(w, h), bitmap(w, h), null);
  baker.startSecondPass();
  for (const [w, h] of sizes) baker.photo(view(w, h), bitmap(w, h), null);
  const { stats } = await baker.finish();
  const afterFinish = { textures: r.liveTextures, buffers: r.liveBuffers };
  baker.destroy();
  return { afterFinish, stats };
}

test("a bake of many photos releases the per-photo textures", async () => {
  const r = new Registry();
  const device = stubDevice(r);
  const few = await bakeOnce(r, device, Array.from({ length: 6 }, () => [64, 64] as [number, number]));
  const many = await bakeOnce(r, device, Array.from({ length: 30 }, () => [64, 64] as [number, number]));
  // The number of photos must not change what stays alive after a bake: the
  // per-photo uploads (two passes each) are destroyed as they are consumed.
  assert.equal(many.afterFinish.textures, few.afterFinish.textures, `${many.afterFinish.textures} vs ${few.afterFinish.textures} textures`);
  assert.equal(many.afterFinish.buffers, few.afterFinish.buffers, `${many.afterFinish.buffers} vs ${few.afterFinish.buffers} buffers`);
  // The baker's own set: 5 atlas textures, 2 frame textures, 2 placeholders,
  // 2 gutters — regardless of how many photos were read.
  assert.ok(many.afterFinish.textures <= 11, `${many.afterFinish.textures} textures alive after the bake`);
});

test("a mixed-size batch rebuilds the frame and keeps the texture sizes consistent", async () => {
  const r = new Registry();
  const device = stubDevice(r);
  const same: [number, number][] = Array.from({ length: 8 }, () => [64, 64]);
  const mixed: [number, number][] = [
    [64, 64], [64, 64], [48, 96], [48, 96], [96, 48], [64, 64], [32, 32], [64, 64],
  ];
  const a = await bakeOnce(r, device, same);
  const b = await bakeOnce(r, device, mixed);
  // the output atlas keeps its own (square) size whatever the photos' sizes
  assert.equal(b.stats.size, 64);
  // frames are rebuilt per size and the old ones destroyed, never accumulating
  assert.equal(b.afterFinish.textures, a.afterFinish.textures, `${b.afterFinish.textures} vs ${a.afterFinish.textures}`);
  assert.ok(b.afterFinish.buffers <= a.afterFinish.buffers, `${b.afterFinish.buffers} vs ${a.afterFinish.buffers}`);
  // the mixed sizes never crashed and the bake produced a coverage figure
  assert.ok(typeof b.stats.photoCoverage === "number");
});

test("destroy() leaves no GPU resource behind", async () => {
  const r = new Registry();
  const device = stubDevice(r);
  const { TextureBaker } = await import("./bake.ts");
  const baker = new TextureBaker(device, fakeMesh(12), 64, 0.01);
  baker.photo(view(64, 64), bitmap(64, 64), null);
  baker.destroy();
  assert.equal(r.liveTextures, 0, `${r.liveTextures} textures leaked`);
  assert.equal(r.liveBuffers, 0, `${r.liveBuffers} buffers leaked`);
});
