import type { SurfaceInputs } from "./types/input.js";
import { createInputs } from "./createInputs.js";
import type { Mesh } from "./types/scene.js";
import type {
  MaterialInstance,
  Parameters,
  SurfaceBinding,
} from "./types/material.js";
import { createRenderer, type Renderer, type Target } from "./renderer.js";
import { createPresentation } from "./presentation.js";

import { readSurfaceColors } from "./surfaceColors.js";

type Entry = {
  mesh: Mesh;
  material: MaterialInstance;
  output?: {
    presentation: ReturnType<typeof createPresentation>;
    target: Target;
  };
  unsubscribe: () => void;
  parameters: Parameters;
  binding?: SurfaceBinding;
  controller: AbortController;
  binder: MaterialInstance["bind"];
};
export type Engine = ReturnType<typeof createEngine>;

/** Stable instance; browser resources belong to each start/stop cycle. */
export function createEngine() {
  const entries = new Map<HTMLElement, Mesh>();
  let running: ReturnType<typeof startEngine> | undefined;
  let failed = false;
  let stopWatchingRange: (() => void) | undefined;
  const engine = {
    entries,
    get failed() {
      return failed;
    },
    fail(error: unknown) {
      if (failed) return;
      failed = true;
      engine.stop();
      for (const mesh of [...entries.values()]) mesh.dispose?.();
      console.error(error);
    },
    start(hdr = false, inputs?: SurfaceInputs) {
      if (running || failed) return;
      try {
        const range = hdr ? matchMedia("(dynamic-range: high)") : null;
        const changed = () => {
          engine.stop();
          engine.start(hdr, inputs);
        };
        range?.addEventListener("change", changed);
        stopWatchingRange = () => range?.removeEventListener("change", changed);
        running = startEngine(
          entries,
          engine.fail,
          range?.matches ?? false,
          inputs,
        );
      } catch (error) {
        engine.fail(error);
      }
    },
    stop() {
      stopWatchingRange?.();
      stopWatchingRange = undefined;
      const current = running;
      running = undefined;
      current?.dispose();
    },
    refreshColors() {
      running?.refreshColors();
    },
    requestMeasure() {
      running?.requestMeasure();
    },
    requestDraw() {
      running?.requestDraw();
    },
    release(mesh: Mesh) {
      running?.release(mesh);
    },
  };
  return engine;
}

/** Sole GPU draw scheduler. Consumer animation clocks only publish parameters. */
function startEngine(
  meshes: Map<HTMLElement, Mesh>,
  fail: (error: unknown) => void,
  hdr: boolean,
  suppliedInputs?: SurfaceInputs,
) {
  let renderer: Renderer | undefined,
    disposed = false,
    drawing = false,
    raf = 0,
    layoutDirty = true,
    positionDirty = true;
  const input = suppliedInputs ? undefined : createInputs(window);
  const inputs = suppliedInputs ?? input!.inputs;
  const entries = new Map<HTMLElement, Entry>();
  const preference = matchMedia("(prefers-color-scheme: dark)");
  let colors = new WeakMap<HTMLElement, ReturnType<typeof readSurfaceColors>>();
  // Identity-stable across cache resets: unchanged values keep their object,
  // so bindings skip parameter writes and GPU uploads after a false alarm.
  const known = new WeakMap<HTMLElement, ReturnType<typeof readSurfaceColors>>();
  function refreshColors() {
    colors = new WeakMap();
    invalidateLayout();
  }
  function readColors(element: HTMLElement) {
    let value = colors.get(element);
    if (!value) {
      const next = readSurfaceColors(element, preference.matches);
      const previous = known.get(element);
      value =
        previous &&
        previous.scheme === next.scheme &&
        previous.rgba.every((channel, i) => channel === next.rgba[i])
          ? previous
          : next;
      known.set(element, value);
      colors.set(element, value);
    }
    return value;
  }
  function invalidate() {
    // Parameter notifications raised by the running draw are already reflected
    // in this frame's uploads; they must not schedule a redundant second pass.
    if (!drawing && !disposed && renderer && !raf)
      raf = requestAnimationFrame(draw);
  }
  function invalidateLayout() {
    layoutDirty = true;
    positionDirty = true;
    invalidate();
  }
  function invalidatePosition() {
    positionDirty = true;
    invalidate();
  }
  function detach(entry: Entry) {
    if (!entry.output) return;
    entry.output.presentation.dispose();
    renderer?.release(entry.output.target);
    entry.output = undefined;
  }
  function drop(entry: Entry) {
    colors.delete(entry.mesh.element);
    known.delete(entry.mesh.element);
    detach(entry);
    const binding = entry.binding;
    entry.binding = undefined;
    try {
      entry.controller.abort();
      binding?.dispose?.();
    } finally {
      entry.unsubscribe();
      resize.unobserve(entry.mesh.element);
    }
  }
  function release(mesh: Mesh) {
    const entry = entries.get(mesh.element);
    if (entry?.mesh !== mesh) return;
    entries.delete(mesh.element);
    try {
      drop(entry);
    } catch (error) {
      fail(error);
    }
  }
  function draw() {
    raf = 0;
    if (disposed || !renderer) return;
    drawing = true;
    try {
      for (const [element, entry] of entries) {
        if (meshes.get(element) !== entry.mesh || !element.isConnected) {
          entries.delete(element);
          drop(entry);
        }
      }
      for (const [element, mesh] of meshes) {
        if (!element.isConnected) continue;
        let entry = entries.get(element);
        let measure = layoutDirty;
        if (!entry) {
          const controller = new AbortController();
          let binding: SurfaceBinding | undefined;
          try {
            binding = mesh.material.bind?.({
              element,
              signal: controller.signal,
              inputs,
              readColors: () => readColors(element),
              requestDraw: invalidatePosition,
              requestMeasure: invalidateLayout,
            });
            binding?.measure?.();
            const material = binding?.material ?? mesh.material;
            entry = {
              controller,
              binding,
              binder: mesh.material.bind,
              mesh,
              material,
              parameters: material.parameters,
              unsubscribe: material.parameters.subscribe(invalidate),
            };
            entries.set(element, entry);
            resize.observe(element);
          } catch (error) {
            controller.abort();
            binding?.dispose?.();
            throw error;
          }
        } else {
          let rebound = false;
          if (entry.binder !== mesh.material.bind) {
            entry.controller.abort();
            entry.binding?.dispose?.();
            entry.binding = undefined;
            entry.controller = new AbortController();
            entry.binder = mesh.material.bind;
            entry.binding = mesh.material.bind?.({
              element,
              signal: entry.controller.signal,
              inputs,
              readColors: () => readColors(element),
              requestDraw: invalidatePosition,
              requestMeasure: invalidateLayout,
            });
            rebound = true;
          }
          if (layoutDirty || rebound) entry.binding?.measure?.();
          const material = entry.binding?.material ?? mesh.material;
          const replaced =
            entry.material !== material ||
            entry.parameters !== material.parameters;
          if (replaced) {
            entry.unsubscribe();
            entry.material = material;
            entry.parameters = material.parameters;
            entry.unsubscribe = material.parameters.subscribe(invalidate);
          }
          measure ||= rebound || replaced;
        }
        // An empty draw program has a binding, but no presentation/resources.
        // Parameter notifications can make it drawable again through this path.
        if (!entry.material.passes.length) {
          detach(entry);
          continue;
        }
        if (!entry.output) {
          const current = entry;
          const presentation = createPresentation({
            element,
            get material() {
              return current.material;
            },
          });
          try {
            presentation.measure(renderer.limit);
            entry.output = {
              presentation,
              target: renderer.createTarget(
                presentation.canvas,
                entry.material,
              ),
            };
          } catch (error) {
            presentation.dispose();
            throw error;
          }
        } else if (measure) entry.output.presentation.measure(renderer.limit);
      }
      layoutDirty = false;
      const items = [];
      for (const entry of entries.values()) {
        if (!entry.output) continue;
        const { target, presentation } = entry.output;
        const frame = presentation.frame(entry.binding, positionDirty);
        if (frame)
          items.push({ target, material: entry.material, frame, presentation });
      }
      positionDirty = false;
      renderer.draw(items);
      for (const item of items) item.presentation.activate();
      // Discard DOM changes the draw itself made (layers, probes, activation);
      // anything observed later belongs to the application and re-reads colors.
      mutations.takeRecords();
    } catch (error) {
      fail(error);
    } finally {
      drawing = false;
    }
    // A binding may still request a follow-up pass from inside its own hooks.
    if ((layoutDirty || positionDirty) && !disposed && renderer && !raf)
      raf = requestAnimationFrame(draw);
  }
  const root = document.documentElement;
  const themeKey = () => JSON.stringify([root.dataset.theme, root.classList.contains("dark"), root.style.colorScheme]);
  let theme = themeKey();
  const themeChanges = new MutationObserver(() => {
    const next = themeKey();
    if (next !== theme) {
      theme = next;
      refreshColors();
    }
  });
  themeChanges.observe(root, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
  preference.addEventListener("change", refreshColors);
  // Inherited CSS (custom properties and color-scheme) can change with any
  // ancestor attribute, DOM reparenting or stylesheet edit. A redraw after such
  // a mutation must re-read colors instead of reusing the cached sample. DOM
  // owned by Surface itself (layers, canvases, color probes, data-oyn-* state)
  // never carries theme information and is ignored.
  const ownNode = (node: Node) =>
    node instanceof Element &&
    (node.hasAttribute("data-oyn-layer") ||
      node.hasAttribute("data-oyn-canvas") ||
      node.hasAttribute("data-oyn-probe"));
  const mutations = new MutationObserver((records) => {
    for (const record of records) {
      if (record.target instanceof Element && ownNode(record.target)) continue;
      if (record.type === "attributes") {
        if (record.attributeName?.startsWith("data-oyn-")) continue;
      } else if (
        [...record.addedNodes, ...record.removedNodes].every(ownNode)
      ) {
        continue;
      }
      refreshColors();
      return;
    }
  });
  mutations.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["style", "class", "open", "hidden", "dir", "data-theme"],
  });
  // Stylesheet edits and swaps retheme every inherited value at once.
  const headChanges = new MutationObserver(refreshColors);
  if (document.head)
    headChanges.observe(document.head, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
  const stylesheetLoaded = (event: Event) => {
    if (event.target instanceof Element && event.target.matches("link,style"))
      refreshColors();
  };
  document.addEventListener("load", stylesheetLoaded, true);
  const resize = new ResizeObserver(refreshColors);
  window.addEventListener("scroll", invalidatePosition, true);
  window.addEventListener("resize", refreshColors);
  window.addEventListener("transitionend", refreshColors, true);
  window.addEventListener("animationend", refreshColors, true);
  // A DPR-only change need not emit an element resize.
  let resolution: MediaQueryList;
  function watchResolution() {
    resolution?.removeEventListener("change", resolutionChanged);
    resolution = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
    resolution.addEventListener("change", resolutionChanged);
  }
  function resolutionChanged() {
    watchResolution();
    invalidateLayout();
  }
  watchResolution();
  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(raf);
    mutations.disconnect();
    themeChanges.disconnect();
    headChanges.disconnect();
    document.removeEventListener("load", stylesheetLoaded, true);
    preference.removeEventListener("change", refreshColors);
    resize.disconnect();
    window.removeEventListener("scroll", invalidatePosition, true);
    window.removeEventListener("resize", refreshColors);
    window.removeEventListener("transitionend", refreshColors, true);
    window.removeEventListener("animationend", refreshColors, true);
    resolution.removeEventListener("change", resolutionChanged);
    const errors: unknown[] = [];
    entries.forEach((entry) => {
      try {
        drop(entry);
      } catch (error) {
        errors.push(error);
      }
    });
    entries.clear();
    input?.dispose();
    renderer?.dispose();
    errors.forEach((error) => console.error(error));
  }
  const failed = (error: unknown) => {
    if (!disposed) fail(error);
  };
  void createRenderer(failed, hdr)
    .then((value) => {
      if (disposed) {
        value.dispose();
        return;
      }
      renderer = value;
      invalidate();
    })
    .catch(failed);
  return {
    refreshColors,
    requestMeasure: invalidateLayout,
    requestDraw: invalidate,
    release,
    dispose,
  };
}
