import {assertEqual, assertFalsy, assertTruthy} from '../assert.js';
import {describe, it} from '../mocha-support.js';
import {createContext, createContext2} from '../webgl.js';
import {MemInfoTracker} from './test-utils.js';

function createExposedPromise() {
  const p = {};
  p.promise = new Promise((resolve, reject) => {
    p.resolve = resolve;
    p.reject = reject;
  });
  return p;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Drives a WEBGL_lose_context cycle and resolves once the restored event has
// been delivered. The caller owns assertions about the lost window.
async function forceContextLossAndRestore(gl, {onLost} = {}) {
  const canvas = gl.canvas;
  const lost = createExposedPromise();
  const restored = createExposedPromise();
  const handleLost = e => {
    // Restoration requires preventDefault on the loss event.
    e.preventDefault();
    if (onLost) {
      onLost();
    }
    lost.resolve();
  };
  const handleRestored = () => restored.resolve();
  canvas.addEventListener('webglcontextlost', handleLost);
  canvas.addEventListener('webglcontextrestored', handleRestored);

  const loseExt = gl.getExtension('WEBGL_lose_context');
  loseExt.loseContext();
  await lost.promise;
  await wait(40);

  loseExt.restoreContext();
  await restored.promise;
  await wait(40);

  canvas.removeEventListener('webglcontextlost', handleLost);
  canvas.removeEventListener('webglcontextrestored', handleRestored);
}

function assertAllZero(info, label) {
  assertEqual(info.memory.texture, 0, `${label}: memory.texture`);
  assertEqual(info.memory.buffer, 0, `${label}: memory.buffer`);
  assertEqual(info.memory.renderbuffer, 0, `${label}: memory.renderbuffer`);
  assertEqual(info.memory.drawingbuffer, 0, `${label}: memory.drawingbuffer`);
  assertEqual(info.memory.total, 0, `${label}: memory.total`);
  assertEqual(info.resources.texture, 0, `${label}: resources.texture`);
  assertEqual(info.resources.buffer, 0, `${label}: resources.buffer`);
  assertEqual(info.resources.renderbuffer, 0, `${label}: resources.renderbuffer`);
  assertEqual(info.resources.program, 0, `${label}: resources.program`);
  assertEqual(info.resources.shader, 0, `${label}: resources.shader`);
  assertEqual(info.resources.framebuffer, 0, `${label}: resources.framebuffer`);
}

describe('acceptance lifecycle tests (A1-A6)', () => {

  it('A1 attributes uploads to the correct texture across texture units', () => {
    const {gl} = createContext();
    const tracker = new MemInfoTracker(gl, 'texture');

    const tex1 = gl.createTexture();
    const tex2 = gl.createTexture();
    tracker.addObjects(2);

    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, tex1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 16, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const tex1Size = 16 * 8 * 4;
    tracker.addMemory(tex1Size);

    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, tex2);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 32, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const tex2Size = 32 * 8 * 4;
    tracker.addMemory(tex2Size);

    // Re-upload tex1 on unit 5 at a new size; the delta must hit tex1 only.
    gl.activeTexture(gl.TEXTURE5);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 8, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const newTex1Size = 8 * 8 * 4;
    tracker.addMemory(newTex1Size - tex1Size);

    // Re-upload tex2 on unit 7 at a new size.
    gl.activeTexture(gl.TEXTURE7);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 8, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const newTex2Size = 8 * 4 * 4;
    tracker.addMemory(newTex2Size - tex2Size);

    // Cross-unit re-upload through unit 5 must not move tex2's accounting.
    gl.activeTexture(gl.TEXTURE5);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const finalTex1Size = 4 * 4 * 4;
    tracker.addMemory(finalTex1Size - newTex1Size);

    const info = gl.getExtension('GMAN_webgl_memory').getMemoryInfo();
    assertEqual(info.memory.texture, finalTex1Size + newTex2Size, 'sum across units');

    gl.deleteTexture(tex1);
    tracker.deleteObjectAndMemory(finalTex1Size);
    gl.deleteTexture(tex2);
    tracker.deleteObjectAndMemory(newTex2Size);
  });

  it('A2 deleting a multi-unit-bound texture frees memory/count and clears bindings', () => {
    const {gl, ext} = createContext();
    const tracker = new MemInfoTracker(gl, 'texture');

    const tex = gl.createTexture();
    tracker.addObjects(1);

    // Same texture object bound on two different units.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.activeTexture(gl.TEXTURE0);

    const texSize = 32 * 32 * 4;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 32, 32, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    tracker.addMemory(texSize);

    gl.deleteTexture(tex);
    tracker.deleteObjectAndMemory(texSize);

    // After deletion GL has unbound the texture; uploading to the same target
    // without rebinding must not throw out of the statistics layer and must not
    // resurrect any count or memory.
    let thrown = null;
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    } catch (e) {
      thrown = e;
    }
    assertFalsy(thrown, 'post-delete upload without rebind must not throw');
    let info = ext.getMemoryInfo();
    assertEqual(info.memory.texture, 0, 'texture memory after stale upload');
    assertEqual(info.resources.texture, 0, 'texture count after stale upload');

    // A brand new texture on the formerly stale unit keys is tracked correctly.
    const fresh = gl.createTexture();
    tracker.addObjects(1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, fresh);
    const freshSize = 16 * 16 * 4;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 16, 16, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    tracker.addMemory(freshSize);

    // Rebind/upload the same fresh texture through the other stale unit.
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, fresh);
    const freshSize2 = 8 * 8 * 4;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 8, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    tracker.addMemory(freshSize2 - freshSize);

    gl.deleteTexture(fresh);
    tracker.deleteObjectAndMemory(freshSize2);
    info = ext.getMemoryInfo();
    assertEqual(info.memory.texture, 0, 'final texture memory');
    assertEqual(info.resources.texture, 0, 'final texture count');
  });

  it('A3 context loss zeroes all stats and restored resources are counted fresh', async() => {
    const {gl, ext} = createContext();
    const loseExt = gl.getExtension('WEBGL_lose_context');
    if (!loseExt) {
      return;
    }

    const lost = createExposedPromise();
    const restored = createExposedPromise();
    const onLost = e => {
      e.preventDefault();
      lost.resolve();
    };
    const onRestored = () => restored.resolve();
    gl.canvas.addEventListener('webglcontextlost', onLost);
    gl.canvas.addEventListener('webglcontextrestored', onRestored);

    const oldTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, oldTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 32, 16, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    const oldBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, oldBuf);
    gl.bufferData(gl.ARRAY_BUFFER, 128, gl.STATIC_DRAW);

    loseExt.loseContext();
    await lost.promise;
    await wait(50);

    assertAllZero(ext.getMemoryInfo(), 'while lost');

    // Calls made while the context is lost must stay side-effect free for stats.
    gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, oldTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 32, 16, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    assertAllZero(ext.getMemoryInfo(), 'lost-window calls');

    loseExt.restoreContext();
    await restored.promise;
    await wait(50);

    // No pre-loss data may survive; the new texture is counted from zero.
    const newTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, newTex);
    const newTexSize = 64 * 24 * 4;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 64, 24, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    const info = ext.getMemoryInfo();
    assertEqual(info.memory.texture, newTexSize, 'post-restore texture memory');
    assertEqual(info.resources.texture, 1, 'post-restore texture count');
    assertEqual(info.memory.total, info.memory.drawingbuffer + newTexSize, 'post-restore total');
    const textures = ext.getResourcesInfo(WebGLTexture);
    assertEqual(textures.length, 1, 'only the new texture is listed');
    assertEqual(textures[0].size, newTexSize, 'new texture record size');

    gl.deleteTexture(newTex);
    const afterDelete = ext.getMemoryInfo();
    assertEqual(afterDelete.memory.texture, 0, 'post-restore delete memory');
    assertEqual(afterDelete.resources.texture, 0, 'post-restore delete count');

    gl.canvas.removeEventListener('webglcontextlost', onLost);
    gl.canvas.removeEventListener('webglcontextrestored', onRestored);
  });

  it('A3b WebGL2 lost-window texStorage calls do not throw or repopulate stats', async() => {
    const {gl, ext} = createContext2();
    if (!gl) {
      return;
    }
    const loseExt = gl.getExtension('WEBGL_lose_context');
    if (!loseExt) {
      return;
    }

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 2, gl.RGBA8, 8, 8);
    assertEqual(ext.getMemoryInfo().memory.texture, 320, 'pre-loss texStorage size');

    const lost = createExposedPromise();
    const restored = createExposedPromise();
    const onLost = e => {
      e.preventDefault();
      lost.resolve();
    };
    const onRestored = () => restored.resolve();
    gl.canvas.addEventListener('webglcontextlost', onLost);
    gl.canvas.addEventListener('webglcontextrestored', onRestored);

    loseExt.loseContext();
    await lost.promise;
    await wait(40);

    let thrown = null;
    try {
      gl.texStorage2D(gl.TEXTURE_2D, 2, gl.RGBA8, 4, 4);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 2, gl.RGBA8, 4, 4, 1);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 1);
      gl.createTexture();
    } catch (e) {
      thrown = e;
    }
    assertFalsy(thrown, 'lost-window WebGL2 calls must not throw');
    assertAllZero(ext.getMemoryInfo(), 'webgl2 while lost');

    loseExt.restoreContext();
    await restored.promise;
    await wait(40);

    const fresh = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, fresh);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 16, 16);
    const info = ext.getMemoryInfo();
    assertEqual(info.memory.texture, 16 * 16 * 4, 'webgl2 post-restore tracking');
    assertEqual(info.resources.texture, 1, 'webgl2 post-restore count');

    gl.canvas.removeEventListener('webglcontextlost', onLost);
    gl.canvas.removeEventListener('webglcontextrestored', onRestored);
  });

  it('A4 query latency stays stable across 200 create/upload/delete rounds', () => {
    const {gl, ext} = createContext();
    const rounds = 200;
    const timings = [];

    for (let i = 0; i < rounds; ++i) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 16, 16, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

      const t0 = performance.now();
      const info = ext.getMemoryInfo();
      timings.push(performance.now() - t0);

      assertEqual(info.memory.texture, 16 * 16 * 4, `round ${i} memory`);
      assertEqual(info.resources.texture, 1, `round ${i} count`);
      gl.deleteTexture(tex);
    }

    const average = values => values.reduce((sum, value) => sum + value, 0) / values.length;
    const firstAvg = average(timings.slice(0, 10));
    const lastAvg = average(timings.slice(-10));
    // The query is O(1) over fixed-size counters; allow a 3x regression plus an
    // absolute noise floor because a sub-microsecond query can read as zero.
    assertTruthy(lastAvg <= Math.max(firstAvg * 3, 0.02),
      `query latency grew with history: first10=${firstAvg}ms last10=${lastAvg}ms`);
    assertEqual(ext.getResourcesInfo(WebGLTexture).length, 0, 'map drained');
    assertEqual(ext.getMemoryInfo().memory.texture, 0, 'memory drained');
  });

  it('A5 500 create/upload/delete rounds retain no tracking entries', () => {
    const {gl, ext} = createContext();
    const rounds = 500;

    for (let i = 0; i < rounds; ++i) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 32, 32, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      ext.getMemoryInfo();
      gl.deleteTexture(tex);
    }

    assertEqual(ext.getResourcesInfo(WebGLTexture).length, 0, 'deleted textures leave the map');
    const info = ext.getMemoryInfo();
    assertEqual(info.memory.texture, 0, 'texture memory after 500 rounds');
    assertEqual(info.resources.texture, 0, 'texture count after 500 rounds');
  });

  it('A6 three loss/restore cycles stay consistent with no doubling or residue', async() => {
    const {gl, ext} = createContext();
    const loseExt = gl.getExtension('WEBGL_lose_context');
    if (!loseExt) {
      return;
    }

    for (let cycle = 1; cycle <= 3; ++cycle) {
      const lost = createExposedPromise();
      const restored = createExposedPromise();
      const onLost = e => {
        e.preventDefault();
        lost.resolve();
      };
      const onRestored = () => restored.resolve();
      gl.canvas.addEventListener('webglcontextlost', onLost);
      gl.canvas.addEventListener('webglcontextrestored', onRestored);

      loseExt.loseContext();
      await lost.promise;
      await wait(40);
      assertAllZero(ext.getMemoryInfo(), `cycle ${cycle} while lost`);

      loseExt.restoreContext();
      await restored.promise;
      await wait(40);
      gl.canvas.removeEventListener('webglcontextlost', onLost);
      gl.canvas.removeEventListener('webglcontextrestored', onRestored);

      const width = 8 + cycle * 4;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      const size = width * 8 * 4;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, 8, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

      const info = ext.getMemoryInfo();
      assertEqual(info.memory.texture, size, `cycle ${cycle} texture memory`);
      assertEqual(info.resources.texture, 1, `cycle ${cycle} texture count (no doubling)`);
      assertEqual(info.memory.texture + info.memory.buffer + info.memory.renderbuffer,
        info.memory.total - info.memory.drawingbuffer, `cycle ${cycle} total invariant`);

      gl.deleteTexture(tex);
      const afterDelete = ext.getMemoryInfo();
      assertEqual(afterDelete.memory.texture, 0, `cycle ${cycle} post-delete memory`);
      assertEqual(afterDelete.resources.texture, 0, `cycle ${cycle} post-delete count`);
    }
  });

  it('A6b loss/restore helper keeps repeated cycles usable via the shared extension', async() => {
    const {gl, ext} = createContext();
    if (!gl.getExtension('WEBGL_lose_context')) {
      return;
    }
    for (let cycle = 0; cycle < 2; ++cycle) {
      await forceContextLossAndRestore(gl);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 12, 12, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      assertEqual(ext.getMemoryInfo().memory.texture, 12 * 12 * 4, `helper cycle ${cycle}`);
      assertEqual(ext.getMemoryInfo().resources.texture, 1, `helper cycle ${cycle} count`);
      gl.deleteTexture(tex);
    }
  });
});
