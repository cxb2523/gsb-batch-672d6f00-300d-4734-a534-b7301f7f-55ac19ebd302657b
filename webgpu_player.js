// webgpu_player.js
//
// Loads a binary recording produced by webgpu_recorder.js (output: "binary") and replays it by
// interpreting the recorded command stream against a live WebGPU device. The recording is the same
// structured form the recorder uses internally — command objects { object, method, result, args,
// async } plus raw data blobs — so this player is a generic interpreter (the generated HTML is just a
// text-compiled version of the same thing).
//
// Usage:
//   import { WebGPUPlayer } from "./webgpu_player.js";
//   const player = new WebGPUPlayer(arrayBuffer);
//   await player.load(canvas);
//   await player.executeAll();                 // replay the whole recording
//   await player.executeToCommand(42);         // replay up to frame-command 42 (auto-submits)
//   await player.resetForPlayback();
//   await player.renderFrame(0);               // drive one recorded frame (animation loop)
//   player.getCommandInfo(42);                 // inspect a command
//   player.getCommandData(42);                 // the data a command uploads
//   player.getIssues();                        // commands skipped for compatibility/errors
//
// The binary container is:
//   "WGPR" | version:u32 | headerLen:u32 | header(JSON utf8) | rawDataSection
//
// Design notes for reliable frame-boundary playback:
//   * The init block runs exactly once. Its variable bindings form the persistent base object map.
//     Every playback/seek session starts from that base by *pruning* frame-only bindings (no copy of
//     the whole table), so repeated replays do not accumulate state or churn the object table.
//   * executeToCommand() replays a prefix and then safely closes any still-open pass/encoder and
//     submits, so stopping in the middle of a frame presents the executed part. Finalization is
//     idempotent and never throws.
//   * Every command is guarded: a missing optional field, an unknown method/object or a malformed
//     argument record is skipped and reported in getIssues() instead of aborting the whole replay.
//   * Data blobs are parsed once into cached TypedArrays and reused for every replay. GPU resources
//     created by frame/seek sessions are tracked and destroyed when the next session starts, so
//     repeated play/seek does not grow native resource usage linearly.
//   * Public playback calls are serialized through a mutex so overlapping clicks/calls cannot
//     interleave command execution or corrupt pass/encoder tracking.

const _typedArrayCtors = {
  Int8Array: Int8Array,
  Uint8Array: Uint8Array,
  Uint8ClampedArray: Uint8ClampedArray,
  Int16Array: Int16Array,
  Uint16Array: Uint16Array,
  Int32Array: Int32Array,
  Uint32Array: Uint32Array,
  Float32Array: Float32Array,
  Float64Array: Float64Array
};

// Parse a binary recording into its header and raw data section.
export function parseWebGPURecording(arrayBuffer) {
  if (!arrayBuffer || typeof arrayBuffer.byteLength !== "number") {
    throw new Error("Not a WebGPU recording (missing ArrayBuffer).");
  }
  const u8 = new Uint8Array(arrayBuffer);
  if (u8.length < 12 || u8[0] !== 0x57 || u8[1] !== 0x47 || u8[2] !== 0x50 || u8[3] !== 0x52) {
    throw new Error("Not a WebGPU recording (bad magic).");
  }
  const view = new DataView(arrayBuffer);
  const version = view.getUint32(4, true);
  const headerLength = view.getUint32(8, true);
  if (!Number.isFinite(headerLength) || headerLength <= 0 || 12 + headerLength > u8.length) {
    throw new Error("Not a WebGPU recording (bad header length).");
  }
  const headerBytes = new Uint8Array(arrayBuffer, 12, headerLength);
  let header;
  try {
    header = JSON.parse(new TextDecoder().decode(headerBytes));
  } catch (e) {
    throw new Error("Not a WebGPU recording (invalid header JSON: " + e.message + ").");
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) {
    throw new Error("Not a WebGPU recording (invalid header).");
  }
  // A view (not a copy) over the raw data section; blobs are sliced/cached lazily.
  const dataBytes = new Uint8Array(arrayBuffer, 12 + headerLength);
  return { version, header, dataBytes };
}

// Internal control-flow signal: a command could not be executed and should be skipped.
class _SkipCommand extends Error {
  constructor(reason) {
    super(reason);
    this.name = "_SkipCommand";
  }
}

export class WebGPUPlayer {
  constructor(arrayBuffer) {
    const parsed = parseWebGPURecording(arrayBuffer);
    this.version = parsed.version;
    this.header = parsed.header;
    this._dataBytes = parsed.dataBytes;

    // Tolerate recordings from other versions that omit the command lists.
    this._initCommands = Array.isArray(this.header.init) ? this.header.init : [];

    // Flatten the per-frame command lists into one indexable stream, remembering each command's
    // frame and position within that frame. Null/non-array frame lists are tolerated.
    this._frameCommands = [];
    const frames = Array.isArray(this.header.frames) ? this.header.frames : [];
    for (let f = 0; f < frames.length; ++f) {
      const list = frames[f];
      if (!Array.isArray(list)) {
        continue;
      }
      for (let i = 0; i < list.length; ++i) {
        this._frameCommands.push({ cmd: list[i], frame: f, indexInFrame: i });
      }
    }

    // var name -> live GPU object for the current execution scope.
    this.objects = {};
    // Keys bound by the init block (the persistent base scope). Pruning resets frame bindings
    // back to exactly this set without copying the whole table.
    this._baseKeys = new Set();
    this._baseObjects = null;
    // Backwards-compatible alias for the post-init object map snapshot.
    this._postInitObjects = null;

    // lazily-built TypedArrays for the data blobs (immutable, cached across replays).
    this._dataCache = [];

    // Replay trackers for partial-execution auto-submit.
    this._openEncoder = null;
    this._openPass = null;
    this._pendingCommandBuffer = null;

    this._initDone = false;
    this._initializing = false;

    // Compatibility / diagnostics: commands skipped because of missing fields, unknown methods or
    // runtime errors. Inspect with getIssues().
    this.issues = [];

    // GPU resources owned by the current replay generation. Disposable Buffer/Texture/QuerySet
    // results created outside init are tracked here and destroyed when the next generation starts,
    // so repeated play/seek cannot accumulate native resources.
    this._sessionResources = new Set();
    // Resources created by the init block live for the player's lifetime and are never auto-destroyed.
    this._initResources = new Set();
    // Canvas swapchain textures returned by getCurrentTexture are owned by the canvas/context and
    // must never be destroyed by the lifecycle cleanup.
    this._canvasOwned = new WeakSet();

    // Serializes public playback calls so overlapping invocations cannot interleave.
    this._execChain = Promise.resolve();

    this._reviver = (key, value) => {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        if (typeof value.__id === "string") {
          return this.objects[value.__id];
        }
        if (typeof value.__data === "number") {
          return this._typedArray(value.__data);
        }
      }
      return value;
    };
  }

  // --- Introspection ---

  getFrameCount() {
    return Array.isArray(this.header.frames) ? this.header.frames.length : 0;
  }

  getCommandCount() {
    return this._frameCommands.length;
  }

  getInitCommandCount() {
    return this._initCommands.length;
  }

  getCommandInfo(index) {
    const fc = this._frameCommands[index];
    if (!fc) {
      return null;
    }
    return this._commandInfo(fc.cmd, { frame: fc.frame, indexInFrame: fc.indexInFrame });
  }

  getInitCommandInfo(index) {
    const cmd = this._initCommands[index];
    if (!cmd) {
      return null;
    }
    return this._commandInfo(cmd, { frame: -1, indexInFrame: index });
  }

  _commandInfo(cmd, extra) {
    let args;
    try {
      args = cmd && cmd.args && cmd.args !== "[]" ? JSON.parse(cmd.args) : [];
    } catch (e) {
      // requestDevice's recorded args are intentionally not valid JSON (they reference the
      // generated requiredFeatures/requiredLimits identifiers); keep the raw string.
      args = cmd ? cmd.args : null;
    }
    return {
      frame: extra.frame,
      indexInFrame: extra.indexInFrame,
      object: cmd ? cmd.object : null,
      method: cmd ? cmd.method : null,
      result: cmd ? cmd.result : null,
      async: !!(cmd && cmd.async && cmd.async !== ""),
      args,
      dataIndices: this._dataIndices(args)
    };
  }

  _dataIndices(parsedArgs) {
    const indices = [];
    const walk = (v) => {
      if (!v || typeof v !== "object") {
        return;
      }
      if (typeof v.__data === "number") {
        indices.push(v.__data);
        return;
      }
      for (const k in v) {
        walk(v[k]);
      }
    };
    walk(parsedArgs);
    return indices;
  }

  // The TypedArray bytes for data blob `index` (cached; never re-copied on replay).
  getData(index) {
    return this._typedArray(index);
  }

  // The data blobs referenced by frame-command `index`, e.g. the bytes a writeBuffer uploads.
  getCommandData(index) {
    const info = this.getCommandInfo(index);
    if (!info) {
      return [];
    }
    return info.dataIndices.map((di) => ({
      index: di,
      type: this.header.data && this.header.data[di] ? this.header.data[di].type : "",
      data: this._typedArray(di)
    }));
  }

  // Commands that were skipped (compatibility or a per-command runtime error). The list is capped.
  getIssues() {
    return this.issues.slice();
  }

  _recordIssue(cmd, meta, reason) {
    const method = (cmd && typeof cmd.method === "string") ? cmd.method : (meta && meta.method) || null;
    const record = {
      method,
      object: cmd && cmd.object != null ? cmd.object : null,
      frame: meta && typeof meta.frame === "number" ? meta.frame : null,
      globalIndex: meta && typeof meta.globalIndex === "number" ? meta.globalIndex : null,
      reason: String(reason == null ? "unknown error" : reason),
      at: Date.now()
    };
    this.issues.push(record);
    if (this.issues.length > 1000) {
      this.issues.splice(0, this.issues.length - 1000);
    }
    // Visible in the console for diagnostics without breaking playback.
    try {
      console.warn(`[WebGPUPlayer] skipped ${record.method || "command"}` +
        ` on ${record.object == null ? "<none>" : record.object}: ${record.reason}`);
    } catch { /* console unavailable */ }
  }

  _typedArray(index) {
    if (this._dataCache[index] !== undefined) {
      return this._dataCache[index];
    }
    const table = Array.isArray(this.header.data) ? this.header.data : [];
    const d = table[index];
    let arr;
    if (!d || !d.type || !d.length) {
      arr = new Uint8Array(0);
    } else {
      const start = Number.isFinite(d.offset) ? d.offset : 0;
      const length = d.length;
      if (start < 0 || length <= 0 || start + length > this._dataBytes.length) {
        // Out-of-range blob from a malformed/foreign recording: use empty bytes rather than throwing.
        arr = new Uint8Array(0);
      } else {
        // Copy the slice into its own ArrayBuffer so the typed array is aligned and standalone.
        // This happens exactly once per blob index; later replays reuse the cached array.
        const slice = this._dataBytes.slice(start, start + length);
        const Ctor = _typedArrayCtors[d.type] || Uint8Array;
        const bytesPerElement = Ctor.BYTES_PER_ELEMENT || 1;
        arr = new Ctor(slice.buffer, 0, Math.floor(slice.byteLength / bytesPerElement));
      }
    }
    this._dataCache[index] = arr;
    return arr;
  }

  // --- Setup ---

  async load(canvas) {
    if (!navigator.gpu) {
      throw new Error("WebGPU is not available.");
    }
    this.canvas = canvas;
    this.adapter = await navigator.gpu.requestAdapter();
    if (!this.adapter) {
      throw new Error("Could not get a WebGPU adapter.");
    }

    // Mirror the generated HTML: enable everything the adapter supports so the recording's
    // device-dependent calls succeed.
    const requiredFeatures = [];
    for (const f of this.adapter.features) {
      requiredFeatures.push(f);
    }
    const requiredLimits = {};
    const exclude = new Set(["minSubgroupSize", "maxSubgroupSize"]);
    for (const x in this.adapter.limits) {
      if (!exclude.has(x)) {
        requiredLimits[x] = this.adapter.limits[x];
      }
    }
    this.device = await this.adapter.requestDevice({ requiredFeatures, requiredLimits });

    this.context = canvas.getContext("webgpu");
    if (this.header.canvasWidth) {
      canvas.width = this.header.canvasWidth;
    }
    if (this.header.canvasHeight) {
      canvas.height = this.header.canvasHeight;
    }
    this._loaded = true;
  }

  _ensureLoaded() {
    if (!this._loaded) {
      throw new Error("WebGPUPlayer.load(canvas) must be called and awaited first.");
    }
  }

  // Serialize public playback calls. A rejected body still releases the chain so later calls run.
  _withLock(fn) {
    const run = this._execChain.then(() => fn());
    this._execChain = run.then(() => undefined, () => undefined);
    return run;
  }

  _resetTrackers() {
    this._openEncoder = null;
    this._openPass = null;
    this._pendingCommandBuffer = null;
  }

  // Remove frame-only variable bindings, keeping the init block's base map intact. This is the
  // replacement for copying the whole post-init object table on every reset/seek.
  _pruneObjectMap() {
    if (!this._initDone) {
      return;
    }
    for (const name of Object.keys(this.objects)) {
      if (!this._baseKeys.has(name)) {
        delete this.objects[name];
      }
    }
  }

  _isDisposableResource(value) {
    if (!value || typeof value !== "object" || typeof value.destroy !== "function") {
      return false;
    }
    // Only the resource types that own explicit native memory and are safe to destroy here.
    if (typeof GPUBuffer !== "undefined" && value instanceof GPUBuffer) return true;
    if (typeof GPUTexture !== "undefined" && value instanceof GPUTexture) return true;
    if (typeof GPUQuerySet !== "undefined" && value instanceof GPUQuerySet) return true;
    return false;
  }

  _disposeResources(set) {
    if (!set) {
      return;
    }
    for (const resource of set) {
      try {
        resource.destroy();
      } catch {
        // Already destroyed or no longer valid; lifecycle cleanup must never break playback.
      }
    }
    set.clear();
  }

  // Start a fresh replay generation: drop the previous session's frame bindings and dispose the
  // GPU resources it created. Init resources (this._initResources) are untouched.
  _beginReplayGeneration() {
    this._pruneObjectMap();
    this._disposeResources(this._sessionResources);
    this._sessionResources = new Set();
    this._resetTrackers();
  }

  // Run the init commands once (creating persistent resources) and record the base variable set.
  async _ensureInit() {
    this._ensureLoaded();
    if (this._initDone) {
      return;
    }
    this.objects = {};
    this.objects[this.header.gpuVar || "gpu"] = navigator.gpu;
    this.objects[this.header.contextVar || "context"] = this.context;
    this._resetTrackers();
    this._initializing = true;
    try {
      for (let i = 0; i < this._initCommands.length; ++i) {
        await this._exec(this._initCommands[i], { phase: "init", globalIndex: i });
      }
    } finally {
      this._initializing = false;
    }
    this._baseKeys = new Set(Object.keys(this.objects));
    this._baseObjects = this.objects;
    // Keep the historical alias pointing at the same base map (older code snapshot-copied it).
    this._postInitObjects = this.objects;
    this._initDone = true;
    this._resetTrackers();
  }

  // --- Public playback entry points ---

  // Replay the entire recording (all init once + all frame commands in one cumulative scope),
  // as recorded. A trailing unfinished encoder/pass is finalized so the last frame is presented.
  async executeAll() {
    return this._withLock(async () => {
      this._ensureLoaded();
      await this._ensureInit();
      this._beginReplayGeneration();
      for (let i = 0; i < this._frameCommands.length; ++i) {
        const fc = this._frameCommands[i];
        await this._exec(fc.cmd, {
          phase: "all", frame: fc.frame, indexInFrame: fc.indexInFrame, globalIndex: i
        });
      }
      await this._finalizePartial();
    });
  }

  // Replay up to and including frame-command `index` (global flattened index). If that command sits
  // inside a render/compute pass or an unfinished command encoder, the open pass is ended, the
  // encoder finished, and the command buffer submitted, so the partial frame is presented.
  async executeToCommand(index) {
    return this._withLock(async () => {
      this._ensureLoaded();
      await this._ensureInit();
      if (this._frameCommands.length === 0) {
        await this._finalizePartial();
        return;
      }
      if (typeof index !== "number" || !Number.isFinite(index)) {
        index = 0;
      }
      if (index < 0) {
        index = 0;
      }
      if (index >= this._frameCommands.length) {
        index = this._frameCommands.length - 1;
      }
      // Every seek is a deterministic prefix replay from the clean init baseline.
      this._beginReplayGeneration();
      for (let i = 0; i <= index; ++i) {
        const fc = this._frameCommands[i];
        await this._exec(fc.cmd, {
          phase: "seek", frame: fc.frame, indexInFrame: fc.indexInFrame, globalIndex: i
        });
      }
      await this._finalizePartial();
    });
  }

  // Prepare for sequential frame playback: run the recording's setup once (cached) and reset the
  // live state to the post-init base. Call once before driving renderFrame() in a loop; calling it
  // again restarts the animation from a clean state and releases the previous loop's frame resources.
  async resetForPlayback() {
    return this._withLock(async () => {
      this._ensureLoaded();
      await this._ensureInit();
      this._beginReplayGeneration();
    });
  }

  // Execute the commands of a single recorded frame on the current state. Pair with
  // resetForPlayback() at the start of a loop; calling renderFrame(0), renderFrame(1), ... in
  // sequence plays the recording as an animation, mirroring how the generated HTML advances frame
  // functions. A frame that was recorded without a trailing submit is still presented by finalize.
  async renderFrame(frameIndex) {
    return this._withLock(async () => {
      this._ensureLoaded();
      await this._ensureInit();
      const frames = Array.isArray(this.header.frames) ? this.header.frames : [];
      const list = frames[frameIndex];
      if (!Array.isArray(list)) {
        return;
      }
      // Defensive: a fresh frame must not inherit tracker state from an aborted previous frame.
      // (A normally completed frame already cleared every tracker via its end/finish/submit.)
      this._resetTrackers();
      for (let i = 0; i < list.length; ++i) {
        await this._exec(list[i], { phase: "frame", frame: frameIndex, indexInFrame: i });
      }
      await this._finalizePartial();
    });
  }

  // Close any pass/encoder left open by a partial execution and submit the resulting command
  // buffer. Idempotent: after the first call all tracker state is cleared, so repeated calls (for
  // example renderFrame's own finalize plus an external pause/step cleanup) are safe no-ops and
  // never throw.
  async _finalizePartial() {
    const pass = this._openPass;
    const encoder = this._openEncoder;
    let commandBuffer = this._pendingCommandBuffer;
    // Clear state first so a failure cannot leave a stale open channel behind.
    this._openPass = null;
    this._openEncoder = null;
    this._pendingCommandBuffer = null;

    if (pass) {
      try {
        pass.end();
      } catch (e) {
        // The pass may already have been ended by its recorded `end` command or be invalid in a
        // foreign recording; the partial frame must still be safely closable.
        this._recordIssue(null, { method: "end" }, "finalize pass.end(): " + (e && e.message || e));
      }
    }
    if (encoder) {
      try {
        commandBuffer = encoder.finish();
      } catch (e) {
        this._recordIssue(null, { method: "finish" }, "finalize encoder.finish(): " + (e && e.message || e));
        commandBuffer = null;
      }
    }
    if (commandBuffer) {
      try {
        this.device.queue.submit([commandBuffer]);
      } catch (e) {
        this._recordIssue(null, { method: "submit" }, "finalize submit(): " + (e && e.message || e));
      }
    }
  }

  _args(cmd) {
    if (!cmd || !cmd.args || cmd.args === "[]") {
      return [];
    }
    return JSON.parse(cmd.args, this._reviver);
  }

  // Execute one recorded command. All failures are contained: the offending command is reported
  // in this.issues and skipped so the rest of the frame/recording continues.
  async _exec(cmd, meta = {}) {
    if (!cmd || typeof cmd !== "object") {
      this._recordIssue(cmd || null, meta, "command is empty or not an object");
      return null;
    }
    const method = typeof cmd.method === "string" ? cmd.method : null;
    if (!method) {
      this._recordIssue(cmd, meta, "command has no method name");
      return null;
    }

    const objectName = cmd.object != null ? cmd.object : null;
    const obj = objectName != null ? this.objects[objectName] : undefined;
    let result;

    try {
      switch (method) {
        // Root objects: bind the player's once-created adapter/device/queue rather than re-creating.
        case "requestAdapter":
          result = this.adapter;
          break;
        case "requestDevice":
          result = this.device;
          break;
        case "__getQueue":
          result = this.device.queue;
          break;
        // Recorder pseudo-methods.
        case "__setCanvasSize": {
          const a = this._safeArgs(cmd, meta);
          if (this.canvas && Array.isArray(a) && a.length >= 2 &&
              (this.canvas.width !== a[0] || this.canvas.height !== a[1])) {
            this.canvas.width = a[0];
            this.canvas.height = a[1];
          }
          break;
        }
        case "__writeData": {
          // Write captured bytes into a mapped buffer range (obj is the ArrayBuffer from
          // getMappedRange). The recorder stores the data index as a RAW cache index here.
          const a = this._safeRawArgs(cmd, meta);
          if (obj == null) {
            throw new _SkipCommand("__writeData receiver (mapped range) is not bound");
          }
          if (!Array.isArray(a) || typeof a[0] !== "number") {
            throw new _SkipCommand("__writeData has no data index");
          }
          const bytes = this._typedArray(a[0]);
          new Uint8Array(obj).set(bytes);
          break;
        }
        case "__writeTexture": {
          const a = this._safeArgs(cmd, meta);
          if (obj == null || typeof obj.writeTexture !== "function") {
            throw new _SkipCommand("__writeTexture receiver queue is not available");
          }
          obj.writeTexture(...a);
          break;
        }
        default: {
          const a = this._safeArgs(cmd, meta);
          if (obj == null) {
            throw new _SkipCommand(`receiver object "${objectName}" is not bound (missing from this version's state)`);
          }
          const fn = obj[method];
          if (typeof fn !== "function") {
            throw new _SkipCommand(`unknown or unsupported method "${objectName}.${method}"`);
          }
          if (cmd.async && cmd.async !== "") {
            result = await fn.apply(obj, a);
          } else {
            result = fn.apply(obj, a);
          }
        }
      }
    } catch (e) {
      // _SkipCommand carries an expected compatibility reason; anything else (including a WebGPU
      // validation error on one command) is also contained so playback continues.
      this._recordIssue(cmd, meta, (e && e.message) ? e.message : String(e));
      return null;
    }

    // Bind the result variable (result may be "" / omitted for commands without a return value).
    if (typeof cmd.result === "string" && cmd.result !== "") {
      this.objects[cmd.result] = result;
    }

    this._trackOpenChannel(method, obj, result);
    this._trackResource(cmd, method, result);
    return result;
  }

  // Parse args with the object/data reviver; record and skip on malformed JSON.
  _safeArgs(cmd, meta) {
    try {
      return this._args(cmd);
    } catch (e) {
      throw new _SkipCommand("invalid args JSON: " + (e && e.message || e));
    }
  }

  // Parse args WITHOUT the reviver (used by __writeData's raw data index).
  _safeRawArgs(cmd, meta) {
    try {
      if (!cmd.args || cmd.args === "[]") {
        return [];
      }
      return JSON.parse(cmd.args);
    } catch (e) {
      throw new _SkipCommand("invalid raw args JSON: " + (e && e.message || e));
    }
  }

  // Update the open pass/encoder/submit trackers used by partial finalization.
  _trackOpenChannel(method, obj, result) {
    switch (method) {
      case "createCommandEncoder":
        this._openEncoder = result;
        break;
      case "beginRenderPass":
      case "beginComputePass":
        this._openPass = result;
        break;
      case "end":
        this._openPass = null;
        break;
      case "finish":
        // Only a command encoder's finish() yields a command buffer to submit (a render bundle
        // encoder's finish() yields a bundle, which is not submitted directly).
        if (obj && typeof GPUCommandEncoder !== "undefined" && obj instanceof GPUCommandEncoder) {
          this._pendingCommandBuffer = result;
          this._openEncoder = null;
        }
        break;
      case "submit":
        this._pendingCommandBuffer = null;
        break;
      default:
        break;
    }
  }

  // Remember disposable resources so session generations can release them.
  _trackResource(cmd, method, result) {
    if (!this._isDisposableResource(result)) {
      if (method === "getCurrentTexture" && result && typeof result === "object") {
        // Canvas swapchain texture: owned by the context; never destroy it ourselves.
        this._canvasOwned.add(result);
      }
      return;
    }
    if (method === "getCurrentTexture" || this._canvasOwned.has(result)) {
      this._canvasOwned.add(result);
      return;
    }
    if (this._initializing) {
      this._initResources.add(result);
    } else {
      this._sessionResources.add(result);
    }
  }
}
