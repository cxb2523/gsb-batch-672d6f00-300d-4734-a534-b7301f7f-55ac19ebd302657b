/// <reference types="@webgpu/types" />
import type { MaterialInstance, StaticData } from "./types/material.js";
import type { Target } from "./gpu/Target.js";
import { createLayouts } from "./gpu/createLayouts.js";
import { createPipelineCache } from "./gpu/createPipelineCache.js";
import { createStaticResources } from "./gpu/createStaticResources.js";

export type { Target } from "./gpu/Target.js";
export type Renderer = Awaited<ReturnType<typeof createRenderer>>;

/** One WebGPU device per engine; acquisition and execution share its failure path. */
export async function createRenderer(
  fail: (error: unknown) => void,
  requestHDR = false,
) {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw Error("WebGPU unavailable; native CSS remains active.");
  const device = await adapter.requestDevice({
    requiredLimits: {
      maxTextureDimension2D: adapter.limits.maxTextureDimension2D,
    },
  });
  let disposed = false;
  device.lost.then((info) => {
    if (!disposed) fail(Error(`Surface GPU device lost: ${info.message}`));
  });
  device.addEventListener("uncapturederror", (event) => {
    if (!disposed) fail(event.error);
  });
  // Check the negotiated mode: older browsers silently ignore toneMapping.
  let hdr = false;
  if (requestHDR) {
    const probe = document.createElement("canvas").getContext("webgpu");
    if (probe?.getConfiguration) {
      probe.configure({
        device,
        format: "rgba16float",
        toneMapping: { mode: "extended" },
      });
      hdr = probe.getConfiguration()?.toneMapping?.mode === "extended";
      probe.unconfigure();
    }
  }
  const format = hdr ? "rgba16float" : navigator.gpu.getPreferredCanvasFormat();
  const layouts = createLayouts(device);
  const { layout, dataLayout } = layouts;
  const { retain, drop } = createStaticResources(device);
  function binding(frame: GPUBuffer, parameters: GPUBuffer, data?: StaticData) {
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: frame } },
      { binding: 1, resource: { buffer: parameters } },
    ];
    if (data) entries.push({ binding: 2, resource: { buffer: retain(data) } });
    return device.createBindGroup({
      layout: data ? dataLayout : layout,
      entries,
    });
  }
  const cache = createPipelineCache(device, format, layouts);
  const targets = new Set<Target>();
  function uniform(size: number) {
    if (size > device.limits.maxUniformBufferBindingSize)
      throw Error("MaterialInstance parameter block exceeds GPU limit.");
    return device.createBuffer({
      size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  function createTarget(
    canvas: HTMLCanvasElement,
    material: MaterialInstance,
  ): Target {
    const context = canvas.getContext("webgpu");
    if (!context) throw Error("Surface WebGPU canvas unavailable.");
    const programs = cache.get(material);
    const frame = uniform(80),
      parameters = uniform(material.parameters.length * 4);
    // The first four vectors change per draw. The negotiated range lasts for the target lifetime.
    if (hdr) device.queue.writeBuffer(frame, 64, new Float32Array([1]));
    const bind = binding(frame, parameters, material.data);
    const target = {
      context,
      frame,
      parameters,
      bind,
      pipelines: programs,
      shader: material.shader,
      passes: material.passes,
      data: material.data,
    };
    targets.add(target);
    context.configure({
      device,
      format,
      alphaMode: "premultiplied",
      ...(hdr && { toneMapping: { mode: "extended" as const } }),
    });
    return target;
  }
  function release(target: Target) {
    drop(target.data);
    target.context.unconfigure();
    target.frame.destroy();
    target.parameters.destroy();
    targets.delete(target);
  }
  function draw(
    items: {
      target: Target;
      material: MaterialInstance;
      frame: Float32Array<ArrayBuffer>;
    }[],
  ) {
    if (!items.length || disposed) return;
    let encoder: GPUCommandEncoder | undefined;
    for (const { target, material, frame } of items) {
      let changed = false;
      if (
        target.shader !== material.shader ||
        target.passes !== material.passes ||
        !!target.data !== !!material.data
      ) {
        changed = true;
        target.pipelines = cache.get(material);
        target.shader = material.shader;
        target.passes = material.passes;
      }
      const size = material.parameters.length * 4;
      if (target.data !== material.data || size !== target.parameters.size) {
        if (size !== target.parameters.size) {
          target.parameters.destroy();
          target.parameters = uniform(size);
        }
        changed = true;
        const bind = binding(target.frame, target.parameters, material.data);
        drop(target.data);
        target.data = material.data;
        target.bind = bind;
      }
      if (
        !target.uploadedFrame ||
        frame.some((value, index) => value !== target.uploadedFrame![index])
      ) {
        changed = true;
        device.queue.writeBuffer(target.frame, 0, frame);
        if (target.uploadedFrame) target.uploadedFrame.set(frame);
        else target.uploadedFrame = frame.slice();
      }
      if (
        target.uploadedParameters !== material.parameters ||
        target.uploadedVersion !== material.parameters.version
      ) {
        changed = true;
        device.queue.writeBuffer(
          target.parameters,
          0,
          material.parameters.snapshot(),
        );
        target.uploadedParameters = material.parameters;
        target.uploadedVersion = material.parameters.version;
      }
      if (!changed) continue;
      encoder ??= device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: target.context.getCurrentTexture().createView(),
            loadOp: "clear",
            storeOp: "store",
            clearValue: [0, 0, 0, 0],
          },
        ],
      });
      pass.setBindGroup(0, target.bind);
      for (const pipeline of target.pipelines) {
        pass.setPipeline(pipeline);
        pass.draw(6);
      }
      pass.end();
    }
    if (encoder) device.queue.submit([encoder.finish()]);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    targets.forEach(release);
    cache.clear();
    device.destroy();
  }
  return {
    createTarget,
    release,
    draw,
    dispose,
    limit: device.limits.maxTextureDimension2D,
  };
}
