// Classic Web Worker for parallel off-thread KTX2 (UASTC/ETC1S -> BC7 / ASTC 4x4 / ETC2) transcoding.
/* global importScripts, BASIS */
importScripts('./lib/basis/basis_transcoder.js');

let basisReady = null;
function getBasis() {
  if (!basisReady) {
    basisReady = fetch('./lib/basis/basis_transcoder.wasm')
      .then((r) => {
        if (!r.ok) throw new Error(`basis wasm HTTP ${r.status}`);
        return r.arrayBuffer();
      })
      .then((wasmBinary) => BASIS({ wasmBinary }))
      .then((M) => {
        M.initializeBasis();
        return M;
      });
  }
  return basisReady;
}

// Cooperative cancellation: the loader normally cancels by terminating the whole
// pool (which kills this thread mid-transcode); a `{ type: 'cancel', id }` message
// lets a job stop between mip levels without tearing the pool down.
const canceledJobs = new Set();

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.type === 'cancel') {
    if (msg.id != null) canceledJobs.add(msg.id);
    return;
  }
  const { id, buffer, basisFmt, withMips = true } = msg;
  if (id == null || !(buffer instanceof ArrayBuffer)) {
    self.postMessage({ id: id ?? -1, ok: false, error: 'KTX2 worker received invalid job' });
    return;
  }
  try {
    const M = await getBasis();
    if (canceledJobs.has(id)) {
      canceledJobs.delete(id);
      self.postMessage({ id, ok: false, canceled: true, error: 'KTX2 transcode canceled' });
      return;
    }
    const file = new M.KTX2File(new Uint8Array(buffer));
    if (!file.isValid()) {
      file.close(); file.delete();
      throw new Error('Invalid KTX2 file');
    }
    const width = file.getWidth();
    const height = file.getHeight();
    const totalLevels = Math.max(1, file.getLevels());
    const numLevels = withMips ? totalLevels : 1;
    if (!file.startTranscoding()) {
      file.close(); file.delete();
      throw new Error('KTX2 startTranscoding failed');
    }

    const levels = [];
    const transfers = [];
    for (let lvl = 0; lvl < numLevels; lvl++) {
      if (canceledJobs.has(id)) {
        canceledJobs.delete(id);
        file.close(); file.delete();
        self.postMessage({ id, ok: false, canceled: true, error: 'KTX2 transcode canceled' });
        return;
      }
      const info = file.getImageLevelInfo(lvl, 0, 0);
      const sz = file.getImageTranscodedSizeInBytes(lvl, 0, 0, basisFmt);
      const dst = new Uint8Array(sz);
      const ok = file.transcodeImage(dst, lvl, 0, 0, basisFmt, 0, -1, -1);
      if (!ok) {
        file.close(); file.delete();
        throw new Error(`KTX2 transcodeImage failed at level ${lvl}`);
      }
      levels.push({
        level: lvl,
        width: info.origWidth,
        height: info.origHeight,
        numBlocksX: info.numBlocksX,
        numBlocksY: info.numBlocksY,
        data: dst.buffer,
      });
      transfers.push(dst.buffer);
    }
    file.close();
    file.delete();
    canceledJobs.delete(id);
    self.postMessage({ id, ok: true, width, height, levels }, transfers);
  } catch (err) {
    canceledJobs.delete(id);
    self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
};
