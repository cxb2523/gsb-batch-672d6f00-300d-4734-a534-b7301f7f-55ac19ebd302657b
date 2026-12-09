import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './environment.mjs';
import { Surface } from '../dist/packages/renderer/src/index.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

function createHost(env, { width = 320, height = 200 } = {}) {
  const host = env.window.document.createElement('div');
  host.style.width = `${width}px`;
  host.style.height = `${height}px`;
  const canvas = env.window.document.createElement('canvas');
  host.append(canvas);
  env.window.document.body.append(host);
  const setRect = (target, w, h) => {
    target.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: w,
      bottom: h,
      width: w,
      height: h,
      toJSON() {},
    });
  };
  setRect(canvas, width, height);
  return { host, canvas, setRect };
}

/** Replace the active backend's draw with a recording wrapper. */
function spyDraw(surface) {
  const calls = [];
  const original = surface.backend.draw;
  surface.backend.draw = (params) => {
    calls.push(params);
    return original.call(surface.backend, params);
  };
  return calls;
}

function fakeTier(name, { maxSize = 640, draw = () => {}, dispose = () => {} } = {}) {
  let onLost = null;
  const backend = { name, maxSize, draw, dispose };
  return {
    backend,
    factory: (_canvas, lost) => {
      onLost = lost;
      return backend;
    },
    emitLost: (message = 'simulated backend loss') => onLost?.(message),
    getLostHandler: () => onLost,
  };
}

function defineHidden(doc, initial = false) {
  const state = { hidden: initial };
  Object.defineProperty(doc, 'hidden', {
    configurable: true,
    get: () => state.hidden,
  });
  Object.defineProperty(doc, 'visibilityState', {
    configurable: true,
    get: () => (state.hidden ? 'hidden' : 'visible'),
  });
  return {
    set(hidden) {
      state.hidden = hidden;
    },
    dispatch() {
      doc.dispatchEvent(new doc.defaultView.Event('visibilitychange'));
    },
  };
}

test('A1: unavailable GPU tiers fall back to Canvas 2D while keeping effect and color', async () => {
  const env = environment();
  let surface;
  try {
    const { canvas, setRect } = createHost(env);
    surface = new Surface(canvas, {
      effect: 'plasma',
      color: '#ff8800',
      preference: 'auto',
      animated: true,
    });
    await surface.ready;
    assert.equal(surface.backendName, 'Canvas 2D');
    assert.equal(surface.state, 'ready');
    assert.equal(surface.effect, 'plasma');
    assert.equal(surface.color, '#ff8800');
    assert.equal(surface.animated, true);

    setRect(surface.canvas, 320, 200);
    const calls = spyDraw(surface);
    await env.flushFrame();
    await env.flushFrame();
    assert.equal(surface.frameCount, 2);
    assert.equal(calls.length, 2);
    const last = calls.at(-1);
    assert.equal(last.mode, 1, 'plasma maps to mode 1');
    assert.deepEqual(
      last.color.map((c) => Number(c.toFixed(4))),
      [1, 0.5333, 0, 1],
    );
    assert.deepEqual(surface.diagnostics().resolution, [320, 200]);
    assert.deepEqual(env.failures, []);

    // Explicit webgl preference also skips the unavailable WebGL2 context and
    // lands on the Canvas 2D tier with the same selection.
    const second = createHost(env);
    const webglOnly = new Surface(second.canvas, {
      effect: 'stars',
      color: '#123456',
      preference: 'webgl',
      animated: false,
    });
    try {
      await webglOnly.ready;
      assert.equal(webglOnly.backendName, 'Canvas 2D');
      assert.equal(webglOnly.state, 'ready');
      assert.equal(webglOnly.effect, 'stars');
      assert.equal(webglOnly.color, '#123456');
      second.setRect(webglOnly.canvas, 160, 120);
      await env.flushFrame();
      assert.equal(webglOnly.frameCount, 1);
    } finally {
      webglOnly.dispose();
    }
  } finally {
    surface?.dispose();
    env.close();
  }
  assert.equal(Surface.activeCount, 0);
});

test('A2: rapid effect and color switches converge on the last selection with one loop', async () => {
  const env = environment();
  let surface;
  try {
    const { canvas, setRect } = createHost(env);
    surface = new Surface(canvas, {
      effect: 'solid',
      color: '#000000',
      preference: 'canvas',
      animated: true,
    });
    await surface.ready;
    setRect(surface.canvas, 320, 200);
    const calls = spyDraw(surface);

    // A burst of synchronous selections; every frame reads the live fields.
    surface.setEffect('plasma');
    surface.setColor('#111111');
    surface.setEffect('spectrum');
    surface.setColor('#222222');
    surface.setEffect('stars');
    surface.setColor('#333333');
    surface.setEffect('plasma');
    surface.setColor('#445566');

    for (let i = 0; i < 5; i++) {
      await env.flushFrame();
      assert.equal(env.frames.size, 1, 'exactly one successor frame is queued');
    }
    assert.equal(surface.effect, 'plasma');
    assert.equal(surface.color, '#445566');
    assert.equal(surface.frameCount, 5);
    assert.equal(calls.length, 5, 'one draw per frame, no duplicate loop');
    const last = calls.at(-1);
    assert.equal(last.mode, 1);
    assert.deepEqual(
      last.color.map((c) => Number(c.toFixed(4))),
      [0x44 / 255, 0x55 / 255, 0x66 / 255, 1].map((c) => Number(c.toFixed(4))),
    );
    assert.deepEqual(env.failures, []);
  } finally {
    surface?.dispose();
    env.close();
  }
  assert.equal(Surface.activeCount, 0);
});

test('A2b: rapid preference switches invalidate stale initialization chains', async () => {
  const env = environment();
  let surface;
  try {
    const { canvas, setRect } = createHost(env);
    surface = new Surface(canvas, {
      effect: 'stars',
      color: '#00ff00',
      preference: 'auto',
      animated: true,
    });
    await tick();
    const first = surface.setPreference('webgl');
    const second = surface.setPreference('canvas');
    await Promise.all([first, second, surface.ready]);
    assert.equal(surface.state, 'ready');
    assert.equal(surface.backendName, 'Canvas 2D');
    // Constructor epoch 1, webgl switch epoch 2, canvas switch epoch 3.
    assert.equal(surface.generation, 3);
    assert.equal(surface.effect, 'stars');
    assert.equal(surface.color, '#00ff00');

    setRect(surface.canvas, 320, 200);
    const calls = spyDraw(surface);
    await env.flushFrame();
    await env.flushFrame();
    assert.equal(surface.frameCount, 2);
    assert.equal(calls.at(-1).mode, 3);
    assert.deepEqual(
      calls.at(-1).color.map((c) => Number(c.toFixed(3))),
      [0, 1, 0, 1],
    );
    assert.deepEqual(env.failures, []);
  } finally {
    surface?.dispose();
    env.close();
  }
  assert.equal(Surface.activeCount, 0);
});

test('A3: runtime backend loss advances to the next tier without losing selection or retrying forever', async () => {
  const env = environment();
  let surface;
  try {
    const { canvas, setRect } = createHost(env);
    const webgl = fakeTier('WebGL 2 Fake', { maxSize: 640 });
    surface = new Surface(canvas, {
      effect: 'spectrum',
      color: '#123456',
      preference: 'webgl',
      animated: true,
      factories: { webgl: webgl.factory },
    });
    await surface.ready;
    assert.equal(surface.backendName, 'WebGL 2 Fake');
    assert.equal(surface.state, 'ready');
    assert.equal(surface.backendIndex, 0);

    setRect(surface.canvas, 320, 200);
    const firstCalls = spyDraw(surface);
    await env.flushFrame();
    assert.equal(firstCalls.length, 1);
    assert.equal(firstCalls[0].mode, 2);

    // Simulate the active backend reporting a lost context/device.
    webgl.emitLost('WebGL context lost');
    await surface.ready;
    assert.equal(surface.state, 'ready', 'recovery reaches the next available tier');
    assert.equal(surface.backendName, 'Canvas 2D');
    assert.equal(surface.backendIndex, 1);
    assert.equal(surface.generation, 2);
    assert.ok(surface.errors.includes('WebGL context lost'));
    assert.equal(surface.effect, 'spectrum');
    assert.equal(surface.color, '#123456');
    assert.equal(surface.animated, true);

    setRect(surface.canvas, 320, 200);
    const nextCalls = spyDraw(surface);
    const framesBefore = surface.frameCount;
    await env.flushFrame();
    await env.flushFrame();
    assert.equal(surface.frameCount, framesBefore + 2);
    assert.equal(nextCalls.length, 2);
    assert.equal(nextCalls.at(-1).mode, 2);
    assert.deepEqual(
      nextCalls.at(-1).color.map((c) => Number(c.toFixed(4))),
      [0x12 / 255, 0x34 / 255, 0x56 / 255, 1].map((c) => Number(c.toFixed(4))),
    );

    // No further recovery churn once the next tier is healthy.
    const generation = surface.generation;
    const errorCount = surface.errors.length;
    await env.flushFrame();
    await tick();
    assert.equal(surface.generation, generation);
    assert.equal(surface.errors.length, errorCount);
    assert.deepEqual(env.failures, []);
  } finally {
    surface?.dispose();
    env.close();
  }
  assert.equal(Surface.activeCount, 0);
});

test('A3b: a draw failure on a non-last tier recovers; the last tier ends in failed state', async () => {
  const env = environment();
  let recovered;
  try {
    const host = createHost(env);
    const broken = fakeTier('Broken GL', {
      maxSize: 640,
      draw() {
        throw new Error('draw exploded');
      },
    });
    recovered = new Surface(host.canvas, {
      effect: 'plasma',
      color: '#aabbcc',
      preference: 'webgl',
      animated: true,
      factories: { webgl: broken.factory },
    });
    await recovered.ready;
    host.setRect(recovered.canvas, 320, 200);
    recovered.invalidate();
    await env.flushFrame();
    await recovered.ready;
    assert.equal(recovered.state, 'ready');
    assert.equal(recovered.backendName, 'Canvas 2D');
    assert.equal(recovered.generation, 2);
    assert.ok(recovered.errors.includes('draw exploded'));
    host.setRect(recovered.canvas, 320, 200);
    await env.flushFrame();
    assert.ok(recovered.frameCount >= 1);
    recovered.dispose();
    recovered = null;

    // Public contract: when even the final (Canvas 2D) tier fails while drawing,
    // the surface enters an explicit failed state with no retry loop.
    const last = createHost(env);
    const finalSurface = new Surface(last.canvas, { preference: 'auto', animated: false });
    await finalSurface.ready;
    assert.equal(finalSurface.backendName, 'Canvas 2D');
    last.setRect(finalSurface.canvas, 320, 200);
    await env.flushFrame();
    assert.equal(finalSurface.frameCount, 1);
    finalSurface.backend.draw = () => {
      throw new Error('last backend draw failure');
    };
    finalSurface.invalidate();
    await env.flushFrame();
    await finalSurface.ready;
    assert.equal(finalSurface.state, 'failed');
    assert.equal(finalSurface.generation, 2);
    const generation = finalSurface.generation;
    finalSurface.invalidate();
    await env.flushFrame();
    await tick();
    assert.equal(finalSurface.generation, generation);
    assert.equal(finalSurface.frameCount, 1);
    finalSurface.dispose();
  } finally {
    recovered?.dispose();
    env.close();
  }
  assert.equal(Surface.activeCount, 0);
});

test('A4: repeated create/dispose cycles release loop, observers, listeners and instances', async () => {
  const env = environment();
  const doc = env.window.document;
  let visibilityAdds = 0;
  let visibilityRemoves = 0;
  const originalAdd = doc.addEventListener.bind(doc);
  const originalRemove = doc.removeEventListener.bind(doc);
  doc.addEventListener = (type, ...args) => {
    if (type === 'visibilitychange') visibilityAdds++;
    return originalAdd(type, ...args);
  };
  doc.removeEventListener = (type, ...args) => {
    if (type === 'visibilitychange') visibilityRemoves++;
    return originalRemove(type, ...args);
  };
  const appRegistry = new Set();
  try {
    for (let i = 0; i < 25; i++) {
      const host = createHost(env);
      const surface = new Surface(host.canvas, {
        effect: ['plasma', 'spectrum', 'stars'][i % 3],
        color: '#123456',
        animated: true,
      });
      appRegistry.add(surface);
      await surface.ready;
      host.setRect(surface.canvas, 240, 160);
      await env.flushFrame();
      assert.equal(surface.frameCount, 1);
      surface.dispose();
      appRegistry.delete(surface);
      assert.equal(surface.disposed, true);
      assert.equal(Surface.activeCount, 0, `live surface leaked on cycle ${i}`);
      assert.equal(env.frames.size, 0, `queued frame leaked on cycle ${i}`);
    }
    assert.equal(appRegistry.size, 0);
    assert.equal(visibilityAdds, 25);
    assert.equal(visibilityRemoves, 25);
    assert.ok(env.resizeObservers.length >= 25);
    for (const observer of env.resizeObservers) assert.equal(observer.disconnected, true);

    // Disposing before initialization settles must also clean up and never throw.
    for (let i = 0; i < 10; i++) {
      const host = createHost(env);
      const surface = new Surface(host.canvas, { effect: 'plasma', animated: true });
      surface.dispose();
      await tick();
      assert.equal(Surface.activeCount, 0);
    }
    assert.deepEqual(env.failures, []);
  } finally {
    doc.addEventListener = originalAdd;
    doc.removeEventListener = originalRemove;
    env.close();
  }
  assert.equal(Surface.activeCount, 0);
});

test('A5: visibility and minimize/resume pause and continue without stacked frames', async () => {
  const env = environment();
  let surface;
  try {
    const { host, canvas, setRect } = createHost(env);
    const visibility = defineHidden(env.window.document);
    surface = new Surface(canvas, { effect: 'plasma', color: '#3a6ea5', animated: true });
    await surface.ready;
    setRect(surface.canvas, 320, 200);

    const counts = [];
    for (let i = 0; i < 3; i++) {
      await env.flushFrame();
      counts.push(surface.frameCount);
      assert.equal(env.frames.size, 1);
    }
    assert.deepEqual(counts, [1, 2, 3]);

    // Page goes to background: loop canceled, frame count frozen.
    visibility.set(true);
    visibility.dispatch();
    assert.equal(env.frames.size, 0);
    await env.flushFrame();
    await env.flushFrame();
    assert.equal(surface.frameCount, 3);
    surface.setColor('#ffffff'); // must not queue while hidden
    assert.equal(env.frames.size, 0);

    // Page returns: exactly one loop resumes, +1 frame per flush.
    visibility.set(false);
    visibility.dispatch();
    assert.equal(env.frames.size, 1);
    await env.flushFrame();
    await env.flushFrame();
    assert.equal(surface.frameCount, 5);

    // Explicit pause/resume (the Media Player integration uses pause()).
    surface.pause(true);
    assert.equal(env.frames.size, 0);
    await env.flushFrame();
    assert.equal(surface.frameCount, 5);
    surface.pause(false);
    await env.flushFrame();
    assert.equal(surface.frameCount, 6);
    assert.equal(env.frames.size, 1);

    // In-app minimize: the host/canvas box collapses to zero. The animated
    // heartbeat keeps the chain alive without drawing; a ResizeObserver wake
    // (or an explicit invalidate) restores full-rate progression.
    setRect(surface.canvas, 0, 0);
    await env.flushFrame();
    assert.equal(surface.frameCount, 6, 'zero-size frame is not counted');
    assert.equal(env.frames.size, 1, 'lightweight heartbeat remains scheduled');
    setRect(surface.canvas, 320, 200);
    const observer = env.resizeObservers.at(-1);
    observer.trigger();
    assert.equal(env.frames.size, 1, 'RO wake coalesces with the heartbeat');
    await env.flushFrame();
    assert.equal(surface.frameCount, 7);
    for (let i = 0; i < 3; i++) {
      await env.flushFrame();
      assert.equal(surface.frameCount, 8 + i, 'single loop: exactly one frame per tick');
    }
    assert.equal(host.isConnected, true);
    assert.deepEqual(env.failures, []);
  } finally {
    surface?.dispose();
    env.close();
  }
  assert.equal(Surface.activeCount, 0);
});

test('A6: internal resolution is capped by the backend budget and keeps aspect ratio', async () => {
  const env = environment();
  const cases = [
    { display: [2000, 1000], expected: [320, 160] },
    { display: [3000, 3000], expected: [320, 320] },
    { display: [1920, 1080], expected: [320, 180] },
    { display: [100, 50], expected: [100, 50] },
    { display: [1280, 720], expected: [320, 180] },
  ];
  const surfaces = [];
  try {
    for (const {
      display: [w, h],
      expected,
    } of cases) {
      const host = createHost(env, { width: w, height: h });
      const surface = new Surface(host.canvas, { preference: 'canvas', animated: false });
      surfaces.push(surface);
      await surface.ready;
      host.setRect(surface.canvas, w, h);
      await env.flushFrame();
      const resolution = surface.diagnostics().resolution;
      assert.deepEqual(resolution, expected, `resolution for ${w}x${h}`);
      assert.ok(resolution[0] <= 320 && resolution[1] <= 320);
      assert.ok(Math.abs(resolution[0] / resolution[1] - w / h) < 0.02, 'aspect ratio preserved');
      assert.equal(surface.canvas.width, resolution[0]);
      assert.equal(surface.canvas.height, resolution[1]);
    }

    // A backend advertising a larger budget is still bounded by the global
    // long-edge ceiling and by its own maxSize.
    const big = createHost(env, { width: 5000, height: 2500 });
    const bigBackend = fakeTier('Big 2D', { maxSize: 4096 });
    const surface = new Surface(big.canvas, {
      preference: 'canvas',
      animated: false,
      factories: { canvas: bigBackend.factory },
    });
    surfaces.push(surface);
    await surface.ready;
    big.setRect(surface.canvas, 5000, 2500);
    await env.flushFrame();
    const resolution = surface.diagnostics().resolution;
    assert.equal(resolution[0], 1280);
    assert.equal(resolution[1], 640);
    assert.ok(resolution[0] <= bigBackend.backend.maxSize);
    assert.deepEqual(env.failures, []);
  } finally {
    for (const surface of surfaces) surface.dispose();
    env.close();
  }
  assert.equal(Surface.activeCount, 0);
});

test('animation switch can stop and restart the self-perpetuating loop', async () => {
  const env = environment();
  let surface;
  try {
    const { canvas, setRect } = createHost(env);
    surface = new Surface(canvas, { effect: 'plasma', animated: true });
    await surface.ready;
    setRect(surface.canvas, 320, 200);
    await env.flushFrame();
    await env.flushFrame();
    assert.equal(surface.frameCount, 2);

    surface.setEffect('solid', { animated: false });
    await env.flushFrame(); // one final frame for the new selection
    assert.equal(surface.frameCount, 3);
    assert.equal(env.frames.size, 0, 'static selection does not self-perpetuate');
    await env.flushFrame();
    assert.equal(surface.frameCount, 3);

    surface.setAnimated(true);
    assert.equal(env.frames.size, 1);
    await env.flushFrame();
    assert.equal(surface.frameCount, 4);
    assert.equal(env.frames.size, 1);
    assert.deepEqual(env.failures, []);
  } finally {
    surface?.dispose();
    env.close();
  }
  assert.equal(Surface.activeCount, 0);
});

test('real WebGL2 context loss wires through the actual webglBackend to Canvas 2D', async () => {
  const env = environment();
  const proto = env.window.HTMLCanvasElement.prototype;
  const originalGetContext = proto.getContext;
  const makeFakeGL = () =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'getShaderParameter' || prop === 'getProgramParameter') return () => true;
          if (prop === 'getShaderInfoLog' || prop === 'getProgramInfoLog') return () => '';
          if (prop === 'createShader' || prop === 'createProgram' || prop === 'getUniformLocation')
            return () => ({});
          if (/^[A-Z0-9_]+$/.test(String(prop))) return 0x8b81;
          return () => {};
        },
      },
    );
  proto.getContext = function getContext(type, attrs) {
    if (type === 'webgl2') return makeFakeGL();
    return originalGetContext.call(this, type, attrs);
  };
  let surface;
  try {
    const { canvas, setRect } = createHost(env);
    surface = new Surface(canvas, { effect: 'stars', color: '#0a0b0c', preference: 'webgl' });
    await surface.ready;
    assert.equal(surface.backendName, 'WebGL 2');
    setRect(surface.canvas, 320, 200);
    await env.flushFrame();
    assert.equal(surface.frameCount, 1);

    surface.canvas.dispatchEvent(new env.window.Event('webglcontextlost'));
    await surface.ready;
    assert.equal(surface.state, 'ready');
    assert.equal(surface.backendName, 'Canvas 2D');
    assert.equal(surface.generation, 2);
    setRect(surface.canvas, 320, 200);
    await env.flushFrame();
    assert.equal(surface.frameCount, 2);
    assert.deepEqual(env.failures, []);
  } finally {
    proto.getContext = originalGetContext;
    surface?.dispose();
    env.close();
  }
  assert.equal(Surface.activeCount, 0);
});
