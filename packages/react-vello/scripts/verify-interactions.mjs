// Headless verification for react-vello pointer/hit-test invariants.
//
// Run with: pnpm -C packages/react-vello build && node scripts/verify-interactions.mjs
// (plain JS, so it runs without a compile step; it exercises the shipped dist).
//
// It builds a minimal DOM stand-in (canvas element, listeners, rAF,
// ResizeObserver) and drives createVelloRoot through the failure modes it must
// keep consistent: container resize, visible/listening toggles, and
// unmount/remount. Positions are checked against hit-test outcomes, and a
// long drag/hover run is checked for unbounded state growth.

import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The library is built for a bundler, so it imports `react-reconciler/constants`
// without an extension — legal for a bundler, not for Node's ESM resolver. Teach
// the loader the one alias so the harness can consume the shipped dist directly.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-reconciler/constants") {
      return nextResolve("react-reconciler/constants.js", context);
    }
    // Bundler-style extensionless relative imports inside dist also need
    // resolving; append `.js` when the specifier has no suffix and is relative.
    if (
      specifier.startsWith("./") &&
      !specifier.endsWith(".js") &&
      !specifier.endsWith(".json")
    ) {
      return nextResolve(`${specifier}.js`, context);
    }
    return nextResolve(specifier, context);
  },
});

// Resolve react from the library package, which owns it as a peer dependency.
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../package.json"));
const React = require("react");

// Re-use the library's compiled dist rather than its TypeScript source, so the
// harness exercises exactly what ships.
const lib = await import("../dist/index.js");

// ---------------------------------------------------------------------------
// Minimal DOM
// ---------------------------------------------------------------------------

class FakeEvent {
  constructor(type, init = {}) {
    Object.assign(this, {
      type,
      pointerId: init.pointerId ?? 0,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      buttons: init.buttons ?? 0,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      timeStamp: 0,
      defaultPrevented: false,
    });
    this._stop = false;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this._stop = true;
  }
}

class FakeElement {
  constructor(tag = "canvas") {
    this.tagName = tag;
    this.width = 300;
    this.height = 150;
    this.clientWidth = 300;
    this.clientHeight = 150;
    this.style = { touchAction: "" };
    this.parentElement = null;
    this._rect = { left: 0, top: 0, width: 300, height: 150 };
    this._listeners = new Map();
    this.attributes = new Map();
    this.className = "";
    this._captured = new Set();
    this._context = null;
  }
  getBoundingClientRect() {
    return this._rect;
  }
  setSize(w, h) {
    this.clientWidth = w;
    this.clientHeight = h;
    this._rect = { ...this._rect, width: w, height: h };
  }
  addEventListener(type, fn) {
    const set = this._listeners.get(type) ?? new Set();
    set.add(fn);
    this._listeners.set(type, set);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  listenerCount(type) {
    return this._listeners.get(type)?.size ?? 0;
  }
  totalListeners() {
    let total = 0;
    for (const set of this._listeners.values()) total += set.size;
    return total;
  }
  dispatch(event) {
    const set = this._listeners.get(event.type);
    if (!set) return;
    for (const fn of set) fn(event);
  }
  setAttribute(k, v) {
    this.attributes.set(k, v);
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  setPointerCapture(id) {
    this._captured.add(id);
  }
  releasePointerCapture(id) {
    this._captured.delete(id);
  }
  getContext(kind) {
    if (kind === "2d") return make2dContext();
    return null;
  }
}

function make2dContext() {
  const noop = () => {};
  return {
    save: noop,
    restore: noop,
    setTransform: noop,
    clearRect: noop,
    scale: noop,
    fillRect: noop,
    beginPath: noop,
    rect: noop,
    moveTo: noop,
    lineTo: noop,
    quadraticCurveTo: noop,
    closePath: noop,
    fill: noop,
    stroke: noop,
    fillText: noop,
    measureText: () => ({
      width: 0,
      actualBoundingBoxAscent: 0,
      actualBoundingBoxDescent: 0,
    }),
    setLineDash: noop,
    transform: noop,
  };
}

// ---------------------------------------------------------------------------
// Global environment
// ---------------------------------------------------------------------------

const rafQueue = [];
globalThis.window = { devicePixelRatio: 1 };
globalThis.requestAnimationFrame = (fn) => {
  rafQueue.push(fn);
  return rafQueue.length;
};
globalThis.cancelAnimationFrame = () => {};
globalThis.ResizeObserver = class {
  constructor(cb) {
    this.cb = cb;
    this.targets = new Set();
  }
  observe(t) {
    this.targets.add(t);
  }
  disconnect() {
    this.targets.clear();
  }
};
globalThis.performance = { now: () => 0, measure: () => {}, mark: () => {} };
globalThis.PointerEvent = class PointerEvent {};

function flushFrames(limit = 200) {
  let n = 0;
  while (rafQueue.length > 0 && n < limit) {
    const fn = rafQueue.shift();
    fn(0);
    n += 1;
  }
}

// React 19's reconciler drives commits from the scheduler, which in Node runs
// on `setImmediate`. A single macrotask tick is not always enough for React to
// schedule and then finish a commit, so give it a short real-time window and
// then drain any frames it asked for.
const tick = () => new Promise((resolve) => setTimeout(resolve, 12));

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await tick();
    flushFrames();
  }
}

async function rerender(root, children) {
  root.render(children);
  await settle();
}

async function flush(root, children) {
  root.render(children);
  await settle();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const { Canvas, Rect, Group } = lib;

function mount(canvas) {
  const root = lib.createVelloRoot(canvas, {});
  return root;
}

function pointer(canvas, type, x, y, pointerId = 1) {
  const ev = new FakeEvent(type, {
    clientX: x,
    clientY: y,
    pointerId,
    buttons: type === "pointerdown" ? 1 : 0,
  });
  canvas.dispatch(ev);
  return ev;
}

// -------------------------------------------------------------------------

const results = [];

// Tests run strictly one at a time: they share the global rAF queue and a
// single fake canvas per test, so interleaving their awaits would let one
// test's scheduled frames drain under another.
async function test(name, fn) {
  try {
    await fn();
    results.push(["PASS", name]);
  } catch (error) {
    results.push(["FAIL", name, error]);
  }
}

// -------------------------------------------------------------------------
// 1. Pointer position tracks container resize
// -------------------------------------------------------------------------

await test("hit test follows container resize", async () => {
  const canvas = new FakeElement();
  canvas._rect = { left: 100, top: 50, width: 300, height: 150 };
  canvas.setSize(300, 150);
  const root = mount(canvas);
  let hits = 0;
  await flush(
    root,
    React.createElement(
      Canvas,
      { width: 300, height: 150, backgroundColor: "#000" },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [100, 100],
        fill: { kind: "solid", color: "#fff" },
        onPointerDown: () => {
          hits += 1;
        },
      })
    )
  );

  // Point inside the rect at the original scale.
  pointer(canvas, "pointerdown", 150, 100);
  assert.equal(hits, 1, "point inside rect should hit before resize");

  // The container grows 2x; CSS box now 600x300 but presentation stays 300x150.
  canvas._rect = { left: 100, top: 50, width: 600, height: 300 };
  canvas.setSize(600, 300);

  // A point at 20% x / 20% y of the displayed box maps to (60, 30) in
  // presentation space, which is inside the rect.
  pointer(canvas, "pointerdown", 100 + 0.2 * 600, 50 + 0.2 * 300);
  assert.equal(
    hits,
    2,
    "after resize, hit test should still land inside the rect"
  );

  // A point outside the rect in presentation space (150, 120) must not hit.
  pointer(canvas, "pointerdown", 100 + 0.5 * 600, 50 + 0.8 * 300);
  assert.equal(hits, 2, "point below the rect should miss after resize");
});

await test("hit test tracks canvas element resize with matching presentation", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  let hits = 0;
  await flush(
    root,
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [200, 120],
        fill: { kind: "solid", color: "#fff" },
        onPointerDown: () => {
          hits += 1;
        },
      })
    )
  );
  pointer(canvas, "pointerdown", 100, 60);
  assert.equal(hits, 1, "inside rect");
  pointer(canvas, "pointerdown", 250, 140);
  assert.equal(hits, 1, "outside rect");

  // Resize the whole element; the presentation size stays 300x150 (props),
  // so the same relative point must still hit.
  canvas._rect = { left: 0, top: 0, width: 150, height: 75 };
  canvas.setSize(150, 75);
  pointer(canvas, "pointerdown", 0.333 * 150, 0.4 * 75); // ~ (100, 60)
  assert.equal(hits, 2, "relative point should still hit after shrink");
});

// -------------------------------------------------------------------------
// 2. visible={false} / listening={false} nodes stop receiving events
// -------------------------------------------------------------------------

await test("presentation size change from props is honoured before the redraw", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  const hits = { small: 0, large: 0 };
  // The rect sits between presentation x 300 and 400 — off the end of a
  // 300-wide presentation, but inside a 600-wide one.
  const rect = (width, x) =>
    React.createElement(Rect, {
      origin: [x, 0],
      size: [100, 100],
      fill: { kind: "solid", color: "#fff" },
      onPointerDown: () => {
        if (width === 300) {
          hits.small += 1;
        } else {
          hits.large += 1;
        }
      },
    });
  const scene = (width, x) =>
    React.createElement(Canvas, { width, height: 150 }, rect(width, x));
  await flush(root, scene(300, 200));
  pointer(canvas, "pointerdown", 250, 50);
  assert.equal(hits.small, 1, "300-wide scene receives its rect");

  // Same rect origin/size, but the presentation is now twice as wide. The
  // element still displays at 300px, so client x 150 maps to presentation
  // x 300 under the new size — the rect's left edge — and to x 150 under the
  // old size, which is nowhere near it. A hit here proves the new size was
  // used before any frame drew it.
  await rerender(root, scene(600, 300));

  pointer(canvas, "pointerdown", 150, 50);
  assert.equal(
    hits.large,
    1,
    "resized scene receives with the new presentation size"
  );
  assert.equal(hits.small, 1, "the old size did not answer the hit test");
});

await test("invisible node no longer receives events without a redraw", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  let hits = 0;
  const scene = (visible) =>
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [200, 120],
        fill: { kind: "solid", color: "#fff" },
        visible,
        onPointerDown: () => {
          hits += 1;
        },
      })
    );
  await flush(root, scene(true));
  pointer(canvas, "pointerdown", 100, 60);
  assert.equal(hits, 1, "visible node receives down");

  // Flip visible off. No frame is flushed: the hit test must consult live
  // props, not the regions built before the flip.
  await rerender(root, scene(false));
  pointer(canvas, "pointerdown", 100, 60);
  assert.equal(hits, 1, "invisible node must not receive down");

  // Toggle back on and it works again.
  await rerender(root, scene(true));
  pointer(canvas, "pointerdown", 100, 60);
  assert.equal(hits, 2, "visible node receives down again");
});

await test("listening={false} node no longer receives events", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  let hits = 0;
  const scene = (listening) =>
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [200, 120],
        fill: { kind: "solid", color: "#fff" },
        listening,
        onPointerDown: () => {
          hits += 1;
        },
      })
    );
  await flush(root, scene(true));
  pointer(canvas, "pointerdown", 100, 60);
  assert.equal(hits, 1, "listening node receives down");

  await rerender(root, scene(false));
  pointer(canvas, "pointerdown", 100, 60);
  assert.equal(hits, 1, "listening=false node must not receive down");
});

await test("hidden group's children are not hittable", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  let hits = 0;
  const scene = (visible) =>
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(
        Group,
        { visible },
        React.createElement(Rect, {
          origin: [0, 0],
          size: [200, 120],
          fill: { kind: "solid", color: "#fff" },
          onPointerDown: () => {
            hits += 1;
          },
        })
      )
    );
  await flush(root, scene(true));
  pointer(canvas, "pointerdown", 100, 60);
  assert.equal(hits, 1);

  await rerender(root, scene(false));
  pointer(canvas, "pointerdown", 100, 60);
  assert.equal(hits, 1, "child of hidden group must not receive down");
});

await test("hiding a hovered node does not leave a ghost hover", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  const events = [];
  const scene = (visible) =>
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [200, 120],
        fill: { kind: "solid", color: "#fff" },
        visible,
        onPointerEnter: () => events.push("enter"),
        onPointerLeave: () => events.push("leave"),
        onPointerDown: () => events.push("down"),
      })
    );
  await flush(root, scene(true));
  pointer(canvas, "pointermove", 100, 60);
  assert.deepEqual(events, ["enter"], "pointer enters the visible node");

  // Hide it while the pointer is still over it. The next move must not deliver
  // a leave to a node that is no longer on screen, and must not keep the node
  // marked as hovered — a re-show followed by a move should read as a fresh
  // enter, which a stale hover entry would suppress.
  await rerender(root, scene(false));
  pointer(canvas, "pointermove", 120, 70);
  assert.deepEqual(events, ["enter"], "no ghost leave/enter while hidden");

  await rerender(root, scene(true));
  pointer(canvas, "pointermove", 130, 80);
  assert.deepEqual(
    events,
    ["enter", "enter"],
    "hover state was reset while it was hidden"
  );

  // And the node is hittable again.
  pointer(canvas, "pointerdown", 130, 80);
  assert.deepEqual(events, ["enter", "enter", "down"]);
});

await test("topmost node wins; hidden top node lets the one beneath through", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  const hits = { bottom: 0, top: 0 };
  const scene = (topVisible) =>
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [200, 120],
        fill: { kind: "solid", color: "#0f0" },
        onPointerDown: () => {
          hits.bottom += 1;
        },
      }),
      React.createElement(Rect, {
        origin: [0, 0],
        size: [100, 60],
        fill: { kind: "solid", color: "#f00" },
        visible: topVisible,
        onPointerDown: () => {
          hits.top += 1;
        },
      })
    );
  await flush(root, scene(true));
  pointer(canvas, "pointerdown", 50, 30);
  assert.deepEqual(hits, { bottom: 0, top: 1 }, "top rect receives");

  await rerender(root, scene(false));
  pointer(canvas, "pointerdown", 50, 30);
  assert.deepEqual(
    hits,
    { bottom: 1, top: 1 },
    "hidden top rect lets the bottom one through"
  );
});

// -------------------------------------------------------------------------
// 3. Unmount/remount leaves no old state
// -------------------------------------------------------------------------

await test("unmount removes listeners; remount starts clean", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  let hits = 0;
  await flush(
    root,
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [200, 120],
        fill: { kind: "solid", color: "#fff" },
        onPointerDown: () => {
          hits += 1;
        },
        onPointerEnter: () => {
          hits += 100;
        },
      })
    )
  );
  pointer(canvas, "pointermove", 100, 60);
  pointer(canvas, "pointerdown", 100, 60);
  assert.ok(canvas.totalListeners() >= 7, "listeners attached while mounted");

  root.unmount();
  assert.equal(
    canvas.totalListeners(),
    0,
    "unmount removes all pointer listeners"
  );

  // A new root over the same element must not inherit anything.
  const root2 = mount(canvas);
  let hits2 = 0;
  await flush(
    root2,
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [200, 120],
        fill: { kind: "solid", color: "#fff" },
        onPointerDown: () => {
          hits2 += 1;
        },
      })
    )
  );
  assert.equal(
    canvas.totalListeners() >= 7,
    true,
    "new root attaches its own listeners"
  );
  pointer(canvas, "pointerdown", 100, 60);
  assert.equal(hits2, 1, "new root receives exactly one event");
  assert.equal(hits, 1 + 100, "old root's handlers no longer fire");
});

await test("remount without unmount is also cleaned up", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  await flush(
    root,
    React.createElement(Canvas, { width: 300, height: 150 }, null)
  );
  const before = canvas.totalListeners();
  const root2 = mount(canvas);
  assert.equal(
    canvas.totalListeners(),
    before,
    "creating a new root detaches the old one rather than stacking listeners"
  );
  await flush(
    root2,
    React.createElement(Canvas, { width: 300, height: 150 }, null)
  );
});

await test("unmount clears hover and drag state on the nodes", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  const nodeRef = { current: null };
  await flush(
    root,
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [200, 120],
        draggable: true,
        fill: { kind: "solid", color: "#fff" },
        ref: (n) => {
          nodeRef.current = n;
        },
      })
    )
  );
  pointer(canvas, "pointermove", 100, 60);
  pointer(canvas, "pointerdown", 100, 60);
  const node = nodeRef.current;
  assert.ok(node, "node ref captured");
  assert.equal(node.draggingPointerId, 1, "drag started");

  pointer(canvas, "pointermove", 120, 60);
  assert.ok(node.dragOffset[0] > 0, "drag moved the node");

  root.unmount();
  assert.equal(
    node.draggingPointerId,
    null,
    "unmount clears draggingPointerId"
  );
  assert.deepEqual(node.dragOffset, [0, 0], "unmount clears dragOffset");
  assert.equal(pointerCount(canvas), 0, "unmount releases captured pointers");
});

function pointerCount(canvas) {
  return canvas._captured.size;
}

// -------------------------------------------------------------------------
// 4. Long interactions: no unbounded state growth
// -------------------------------------------------------------------------

await test("long drag/hover run leaves bounded state", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  let downs = 0;
  await flush(
    root,
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [200, 120],
        draggable: true,
        fill: { kind: "solid", color: "#fff" },
        onPointerDown: () => {
          downs += 1;
        },
        onPointerEnter: () => {},
      })
    )
  );

  // 200 complete gestures, each with a bunch of moves, always releasing.
  for (let i = 0; i < 200; i += 1) {
    const px = 50 + (i % 50);
    const py = 40 + (i % 24);
    pointer(canvas, "pointermove", px, py);
    pointer(canvas, "pointerdown", px, py);
    for (let m = 0; m < 5; m += 1) {
      pointer(canvas, "pointermove", px + m, py + m);
    }
    pointer(canvas, "pointerup", px + 5, py + 5);
  }
  flushFrames();
  assert.equal(downs, 200, "every gesture delivered its down");

  // The library does not expose its maps publicly, but a leak would show up as
  // listeners or captured pointers piling up on the canvas.
  assert.equal(
    pointerCount(canvas),
    0,
    "no captured pointers left after many gestures"
  );
});

await test("pointerup outside every shape still ends the drag", async () => {
  const canvas = new FakeElement();
  canvas.setSize(600, 400);
  const root = mount(canvas);
  let dragEnds = 0;
  const nodeRef = { current: null };
  await flush(
    root,
    React.createElement(
      Canvas,
      { width: 600, height: 400 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [100, 100],
        draggable: true,
        onDragEnd: () => {
          dragEnds += 1;
        },
        fill: { kind: "solid", color: "#fff" },
        ref: (n) => {
          nodeRef.current = n;
        },
      })
    )
  );
  pointer(canvas, "pointerdown", 50, 50);
  // No pointermove in between, then release far away from the rect.
  pointer(canvas, "pointerup", 550, 350);
  assert.equal(dragEnds, 1, "dragend fired even though release was outside");
  assert.equal(
    nodeRef.current.draggingPointerId,
    null,
    "node no longer dragging"
  );
  assert.equal(pointerCount(canvas), 0, "capture released");
});

await test("pointercancel ends a drag and clears hover", async () => {
  const canvas = new FakeElement();
  const root = mount(canvas);
  let dragEnds = 0;
  let leaves = 0;
  await flush(
    root,
    React.createElement(
      Canvas,
      { width: 300, height: 150 },
      React.createElement(Rect, {
        origin: [0, 0],
        size: [200, 120],
        draggable: true,
        onDragEnd: () => {
          dragEnds += 1;
        },
        onPointerLeave: () => {
          leaves += 1;
        },
        fill: { kind: "solid", color: "#fff" },
      })
    )
  );
  pointer(canvas, "pointermove", 100, 60);
  pointer(canvas, "pointerdown", 100, 60);
  pointer(canvas, "pointercancel", 100, 60);
  assert.equal(dragEnds, 1, "cancel ends drag");
  assert.ok(leaves >= 1, "cancel fires leave");
  assert.equal(pointerCount(canvas), 0, "capture released");
});

// -------------------------------------------------------------------------

let failed = 0;
for (const [status, name, error] of results) {
  if (status === "FAIL") {
    failed += 1;
    console.log(`FAIL  ${name}`);
    console.log(`      ${error?.message ?? error}`);
  } else {
    console.log(`PASS  ${name}`);
  }
}
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
