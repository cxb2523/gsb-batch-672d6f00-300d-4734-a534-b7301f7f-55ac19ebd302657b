// WebGPU KTX2 Compressed Texture Loader — stable load chain.
//
//   BC7 (Desktop) / ASTC 4x4 (Mobile) / ETC2 (capability fallback).
//
// Guarantees (see web/scene03_live.html callers):
//   1. One transcode per image: concurrent requests for the same image share a
//      single worker job and the resulting GPUTexture (single-flight + cache).
//   2. Format is chosen once from the actual device features. When no compressed
//      format is available, createKtx2Loader() returns null and the caller runs
//      the ENTIRE texture chain on plain bitmaps — never a mixed half/half set.
//   3. Bounded background work: a FIFO queue with at most `workerCount` jobs
//      dispatched at once (one outstanding job per worker thread).
//   4. Teardown is generation-scoped: terminate() cancels queued/in-flight jobs,
//      rejects every waiter with Ktx2CanceledError, kills the worker threads and
//      drops all registries. Worker replies whose id is no longer registered are
//      ignored, and no texture is created/uploaded after cancellation, so late
//      results can never write back into a destroyed scene.
//
// The loader owns only the transcode pool and the compressed textures it creates.
// GPUTexture lifetime is owned by the caller's GPUDevice (the scene destroys the
// device on teardown, which releases every texture); terminate() intentionally
// does not destroy handed-out textures so an early pool reclaim (mobile boot)
// keeps already-bound textures valid.

export class Ktx2CanceledError extends Error {
  constructor(message = 'KTX2 loader was terminated') {
    super(message);
    this.name = 'Ktx2CanceledError';
    this.code = 'KTX2_CANCELED';
  }
}

// Pick the compressed format this device can actually sample.
// `features` may be a GPUFeatureMap (device.features), a Set/array of feature
// names, or null/undefined.
export function selectKtx2Format(features) {
  if (!features) return null;
  const has = typeof features.has === 'function'
    ? (name) => { try { return !!features.has(name); } catch { return false; } }
    : (name) => Array.from(features).includes(name);
  // Prefer BC7 on Desktop (macOS/Windows/Linux), ASTC 4x4 on Mobile (iOS/Android),
  // ETC2 as the last compressed resort. basisFmt values match the Basis Universal
  // transcode_texture_format enum used by ktx2_worker.js.
  if (has('texture-compression-bc')) {
    return { gpuFormat: 'bc7-rgba-unorm', basisFmt: 6, blockW: 4, blockH: 4, bytesPerBlock: 16 };
  }
  if (has('texture-compression-astc')) {
    return { gpuFormat: 'astc-4x4-unorm', basisFmt: 10, blockW: 4, blockH: 4, bytesPerBlock: 16 };
  }
  if (has('texture-compression-etc2')) {
    return { gpuFormat: 'etc2-rgba8unorm', basisFmt: 1, blockW: 4, blockH: 4, bytesPerBlock: 16 };
  }
  return null;
}

const DEFAULT_WORKER_URL = new URL('./ktx2_worker.js?v=20261210a', import.meta.url);

export async function createKtx2Loader(device, {
  manifestUrl = '../scenes/03-forest-house/ktx2/manifest.json',
  tier = 'd', // 'd' (desktop full-res) or 'm' (mobile 512-1024px)
  workerCount = 4,
  maxActive = workerCount, // hard cap on simultaneously dispatched transcode jobs
  basePrefix = '../',
  workerUrl = DEFAULT_WORKER_URL, // injection seam for offline/lifecycle tests
} = {}) {
  const fmt = selectKtx2Format(device?.features);
  if (!fmt) return null;

  // The manifest is the index from original bitmap URLs to tiered KTX2 files.
  // A missing/unreadable manifest means "no compressed assets here" -> the whole
  // chain must stay on bitmaps rather than failing half-way.
  let manifest = null;
  try {
    const r = await fetch(manifestUrl, { cache: 'default' });
    if (!r.ok) return null;
    manifest = await r.json();
  } catch {
    return null;
  }
  const fileMap = manifest?.files;
  if (!fileMap || typeof fileMap !== 'object') return null;

  const poolSize = Math.max(1, Math.min(8, Number(workerCount) | 0 || 1));
  const concurrency = Math.max(1, Math.min(poolSize, Number(maxActive) | 0 || poolSize));

  // ---- lifecycle state -------------------------------------------------------
  let alive = true;
  let nextJobId = 1;

  /** @type {{ w: Worker, busy: boolean, dead: boolean }[]} */
  const pool = [];
  /** Jobs waiting for a free worker slot. */
  const queue = [];
  /** id -> { job, slot } for jobs currently dispatched to a worker. */
  const active = new Map();
  /**
   * Texture-level single-flight cache: requestKey -> Promise<GPUTexture|null>.
   * A resolved promise keeps the shared texture for the loader's lifetime, so
   * repeated requests for the same image cost nothing. Null means "compressed
   * attempt failed for this image; caller must bitmap-fallback" (deleted so a
   * later request can retry).
   */
  const texJobs = new Map();
  /** Decode-level single-flight: ktxUrl#mip -> Promise<DecodedMessage>. */
  const decodeJobs = new Map();

  const stats = {
    format: fmt.gpuFormat,
    tier,
    workerCount: poolSize,
    maxActive: concurrency,
    workersCreated: 0,
    workersTerminated: 0,
    jobsQueued: 0,   // total jobs that entered the queue
    jobsStarted: 0,  // total worker jobs dispatched (actual transcodes)
    jobsSucceeded: 0,
    jobsFailed: 0,
    dedupHits: 0,    // requests served by an existing texture/decode job
    texturesCreated: 0,
    activeJobs: 0,   // live gauge for the concurrency cap
    queuedJobs: 0,
  };

  function normalizeRel(url) {
    const clean = String(url).split('?')[0].split('#')[0];
    const idx = clean.indexOf('scenes/');
    return idx >= 0 ? clean.slice(idx) : clean.replace(/^\.\.\//, '');
  }

  function resolveKtx2Url(origUrl) {
    const rel = normalizeRel(origUrl);
    const entry = fileMap[rel];
    if (!entry) return null;
    const kRel = entry[tier] || entry.d || entry.m;
    return kRel ? (basePrefix + kRel) : null;
  }

  // ---- worker pool / bounded scheduler --------------------------------------
  function spawnWorker() {
    let w;
    try {
      w = new Worker(workerUrl);
    } catch (err) {
      // If the very first worker cannot be constructed the compressed chain is
      // unusable; return null-equivalent by throwing to the caller bootstrap.
      throw err;
    }
    const slot = { w, busy: false, dead: false };
    w.onmessage = (ev) => handleWorkerMessage(slot, ev?.data);
    w.onerror = (err) => handleWorkerError(slot, err);
    pool.push(slot);
    stats.workersCreated++;
    return slot;
  }

  function rejectJob(job, err) {
    if (job.settled) return;
    job.settled = true;
    try { job.reject(err); } catch {}
  }

  function handleWorkerMessage(slot, msg) {
    if (!alive || !msg || msg.id == null) return;
    const a = active.get(msg.id);
    if (!a || a.slot !== slot) {
      // Stale/late reply (e.g. after terminate cleared the registry): drop it.
      return;
    }
    active.delete(msg.id);
    slot.busy = false;
    stats.activeJobs = active.size;
    const job = a.job;
    if (msg.ok) {
      stats.jobsSucceeded++;
      job.settled = true;
      job.resolve(msg);
    } else {
      stats.jobsFailed++;
      rejectJob(job, new Error(msg.error || 'KTX2 worker error'));
    }
    pump();
  }

  function handleWorkerError(slot, err) {
    slot.dead = true;
    slot.busy = false;
    // The worker is gone; fail its in-flight job so callers take the bitmap path
    // (or observe cancellation during teardown). Replace the slot lazily.
    for (const [id, a] of [...active.entries()]) {
      if (a.slot !== slot) continue;
      active.delete(id);
      stats.activeJobs = active.size;
      stats.jobsFailed++;
      rejectJob(a.job, new Error(err?.message || 'KTX2 worker crashed'));
    }
    try { slot.w.terminate(); } catch {}
    stats.workersTerminated++;
    const i = pool.indexOf(slot);
    if (i >= 0) pool.splice(i, 1);
    if (alive) pump();
  }

  async function executeJob(slot, job) {
    try {
      const res = await fetch(job.ktxUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${job.ktxUrl}`);
      const buffer = await res.arrayBuffer();
      if (!alive || job.settled) return; // terminated while fetching
      // Transfer the compressed bytes into the worker (zero-copy).
      slot.w.postMessage(
        { id: job.id, buffer, basisFmt: fmt.basisFmt, withMips: job.withMips },
        [buffer],
      );
      // Settlement happens in handleWorkerMessage.
    } catch (e) {
      if (!alive || job.settled) return;
      const idx = queue.indexOf(job);
      if (idx >= 0) queue.splice(idx, 1);
      if (active.get(job.id)?.slot === slot) {
        active.delete(job.id);
        slot.busy = false;
        stats.activeJobs = active.size;
      }
      stats.jobsFailed++;
      rejectJob(job, e instanceof Error ? e : new Error(String(e)));
      pump();
    }
  }

  function pump() {
    if (!alive) return;
    while (queue.length > 0 && active.size < concurrency) {
      let slot = pool.find((s) => !s.busy && !s.dead);
      if (!slot && pool.length < poolSize) {
        try { slot = spawnWorker(); }
        catch {
          // Worker construction failed: fail the whole queue fast so callers
          // fall back to bitmaps instead of hanging.
          const err = new Error('KTX2 worker pool unavailable');
          while (queue.length) rejectJob(queue.shift(), err);
          stats.queuedJobs = queue.length;
          return;
        }
      }
      if (!slot) break; // pool saturated; a completion will call pump() again

      const job = queue.shift();
      stats.queuedJobs = queue.length;
      job.id = nextJobId++;
      slot.busy = true;
      active.set(job.id, { job, slot });
      stats.jobsStarted++;
      stats.activeJobs = active.size;
      void executeJob(slot, job);
    }
  }

  // One transcode per distinct KTX URL + mip policy, shared by every caller.
  function transcodeShared(ktxUrl, withMips) {
    const dKey = `${withMips ? 1 : 0}:${ktxUrl}`;
    const existing = decodeJobs.get(dKey);
    if (existing) { stats.dedupHits++; return existing; }

    const promise = new Promise((resolve, reject) => {
      const job = { ktxUrl, withMips, resolve, reject, settled: false, id: 0 };
      queue.push(job);
      stats.jobsQueued++;
      stats.queuedJobs = queue.length;
      pump();
    });
    decodeJobs.set(dKey, promise);
    // Do not retain decoded CPU buffers after settlement: the GPU texture cache
    // owns the reusable result; dropping this entry lets the transferred-back
    // level buffers be GC'd right after upload.
    promise.then(
      () => decodeJobs.delete(dKey),
      () => decodeJobs.delete(dKey),
    );
    return promise;
  }

  // ---- GPU upload ------------------------------------------------------------
  function uploadLevelsToLayer(tex, levels, layerIdx = 0) {
    for (const lv of levels) {
      // Compressed copies are addressed in blocks: the layout row stride is the
      // block-row byte size and the copy extent is block-granular texels
      // (Basis pads sub-block mip tails to a full block).
      const blocksX = Math.max(1, lv.numBlocksX | 0);
      const blocksY = Math.max(1, lv.numBlocksY | 0);
      const bytesPerRow = blocksX * fmt.bytesPerBlock;
      const rowsPerImage = blocksY;
      const copyW = blocksX * fmt.blockW;
      const copyH = blocksY * fmt.blockH;
      device.queue.writeTexture(
        { texture: tex, mipLevel: lv.level, origin: [0, 0, layerIdx] },
        new Uint8Array(lv.data),
        { bytesPerRow, rowsPerImage },
        [copyW, copyH, 1],
      );
    }
  }

  function validateLevels(decoded, layerCount) {
    if (!decoded || !Array.isArray(decoded.levels) || decoded.levels.length === 0) {
      throw new Error('KTX2 decode returned no levels');
    }
    const w = decoded.width | 0, h = decoded.height | 0;
    if (w <= 0 || h <= 0) throw new Error('KTX2 decode returned bad dimensions');
    for (let l = 0; l < decoded.levels.length; l++) {
      const lv = decoded.levels[l];
      if (!lv?.data || !(lv.data.byteLength > 0)) throw new Error(`KTX2 level ${l} has no data`);
      const expectBytes = Math.max(1, lv.numBlocksX | 0) * Math.max(1, lv.numBlocksY | 0) * fmt.bytesPerBlock;
      if (lv.data.byteLength < expectBytes) {
        throw new Error(`KTX2 level ${l} data ${lv.data.byteLength}B < expected ${expectBytes}B`);
      }
    }
    return { w, h, mips: decoded.levels.length };
  }

  // ---- Public loads ----------------------------------------------------------
  async function tryLoadTex2D(origUrl, withMips = true) {
    if (!alive) throw new Ktx2CanceledError();
    const ktxUrl = resolveKtx2Url(origUrl);
    if (!ktxUrl) return null; // no compressed mapping for this bitmap -> bitmap path

    const reqKey = `2d:${ktxUrl}#${withMips ? 1 : 0}`;
    let job = texJobs.get(reqKey);
    if (!job) {
      job = (async () => {
        let decoded;
        try {
          decoded = await transcodeShared(ktxUrl, withMips);
        } catch (e) {
          if (e instanceof Ktx2CanceledError || !alive) throw new Ktx2CanceledError();
          console.warn('KTX2 fallback to bitmap for', origUrl, e?.message || e);
          texJobs.delete(reqKey); // allow a later retry
          return null;
        }
        if (!alive) throw new Ktx2CanceledError();
        try {
          const { w, h, mips } = validateLevels(decoded, 1);
          const tex = device.createTexture({
            size: [w, h, 1],
            mipLevelCount: mips,
            format: fmt.gpuFormat,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          });
          stats.texturesCreated++;
          uploadLevelsToLayer(tex, decoded.levels, 0);
          return tex; // shared by every caller of this image
        } catch (e) {
          if (!alive) throw new Ktx2CanceledError();
          console.warn('KTX2 upload fallback to bitmap for', origUrl, e?.message || e);
          texJobs.delete(reqKey);
          return null;
        }
      })();
      texJobs.set(reqKey, job);
    } else {
      stats.dedupHits++;
    }
    return job;
  }

  async function tryLoadTexArray(origUrls) {
    if (!alive) throw new Ktx2CanceledError();
    if (!Array.isArray(origUrls) || origUrls.length === 0) return null;
    const ktxUrls = origUrls.map(resolveKtx2Url);
    // Atomic gate: every layer must have a compressed mapping or the caller
    // builds the whole array from bitmaps (no compressed/bitmap layer mix).
    if (ktxUrls.some((u) => !u)) return null;

    const reqKey = `arr:${ktxUrls.join('|')}#1`;
    let job = texJobs.get(reqKey);
    if (!job) {
      job = (async () => {
        let layers;
        try {
          layers = await Promise.all(ktxUrls.map((u) => transcodeShared(u, true)));
        } catch (e) {
          if (e instanceof Ktx2CanceledError || !alive) throw new Ktx2CanceledError();
          console.warn('KTX2 array fallback to bitmap:', e?.message || e);
          texJobs.delete(reqKey);
          return null;
        }
        if (!alive) throw new Ktx2CanceledError();
        try {
          const first = validateLevels(layers[0], layers.length);
          const w = first.w, h = first.h, mips = first.mips;
          for (let i = 1; i < layers.length; i++) {
            const info = validateLevels(layers[i], layers.length);
            // All array layers must share identical dimensions/mip chain and
            // per-level block grids, otherwise the 2d-array texture would be
            // malformed (the classic source of 花屏/mixed sampling).
            if (info.w !== w || info.h !== h || info.mips !== mips) {
              throw new Error(`array layer ${i} size/mips mismatch (${info.w}x${info.h}@${info.mips} vs ${w}x${h}@${mips})`);
            }
            for (let l = 0; l < mips; l++) {
              const a = layers[0].levels[l], b = layers[i].levels[l];
              if ((a.numBlocksX | 0) !== (b.numBlocksX | 0) || (a.numBlocksY | 0) !== (b.numBlocksY | 0)) {
                throw new Error(`array layer ${i} block grid mismatch at level ${l}`);
              }
            }
          }
          const tex = device.createTexture({
            size: [w, h, layers.length],
            mipLevelCount: mips,
            format: fmt.gpuFormat,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          });
          stats.texturesCreated++;
          layers.forEach((dec, idx) => uploadLevelsToLayer(tex, dec.levels, idx));
          return tex;
        } catch (e) {
          if (!alive) throw new Ktx2CanceledError();
          console.warn('KTX2 array upload fallback to bitmap:', e?.message || e);
          texJobs.delete(reqKey);
          return null;
        }
      })();
      texJobs.set(reqKey, job);
    } else {
      stats.dedupHits++;
    }
    return job;
  }

  // ---- Teardown --------------------------------------------------------------
  function terminate() {
    if (!alive) return;
    alive = false;
    const canceled = new Ktx2CanceledError('KTX2 loader terminated');

    // Cancel everything still queued and every job in flight. Waiters on the
    // texture/decode promises observe Ktx2CanceledError and callers must stop
    // (the scene wrapper suppresses this during teardown instead of falling
    // through to bitmap uploads on a destroyed device).
    for (const job of queue) rejectJob(job, canceled);
    queue.length = 0;
    for (const a of active.values()) rejectJob(a.job, canceled);
    active.clear();
    stats.activeJobs = 0;
    stats.queuedJobs = 0;

    // Detach handlers BEFORE terminate so a dying worker's late error/message
    // cannot resurrect state; then kill every background thread.
    for (const slot of pool) {
      try { slot.w.onmessage = null; slot.w.onerror = null; } catch {}
      try { slot.w.terminate(); } catch {}
      stats.workersTerminated++;
    }
    pool.length = 0;

    // Drop single-flight registries. Resolved texture promises remain only via
    // the caller's own references (the GPU textures stay valid until the device
    // is destroyed); pending chains are already rejected above.
    decodeJobs.clear();
    texJobs.clear();
  }

  return {
    format: fmt.gpuFormat,
    tier,
    stats,
    tryLoadTex2D,
    tryLoadTexArray,
    terminate,
  };
}
