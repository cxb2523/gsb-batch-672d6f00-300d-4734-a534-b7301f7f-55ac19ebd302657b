// ─── Bounded tile stores and lifecycle primitives ──────────────────────────────
//
// Every tile manager (2D imagery, image-terrain DTM, quantized-mesh, sat cache)
// shares the same requirements:
//   1. the cache must stay HARD-bounded — it can never grow with browsing history;
//   2. tiles still needed by the current view must never be evicted;
//   3. tiles that leave the view are evicted before LRU candidates;
//   4. an evicted tile's GPU resources are released immediately, and revisiting
//      the same region simply reloads it (no holes: render filters only draw what
//      the current view needs);
//   5. async loads started by an outdated manager must never touch the GL context.

/**
 * Bounded LRU map of tile entries keyed by tile identity string.
 *
 * Entries are opaque objects; the caller passes a `dispose(entry)` callback that
 * releases whatever GPU resources the entry owns (textures, buffers).
 */
export class LruTileStore {
  constructor({ dispose } = {}) {
    this._map = new Map()
    // Most-recently-used at the end. Map iteration order alone is not enough
    // because loading entries are inserted before they become usable, so recency
    // is tracked explicitly via touch().
    this._lru = []
    this._dispose = typeof dispose === 'function' ? dispose : null
  }

  get size() { return this._map.size }
  has(key) { return this._map.has(key) }
  get(key) { return this._map.get(key) }

  /** Insert a new entry without changing recency of any other entry. */
  set(key, entry) {
    if (!this._map.has(key)) this._lru.push(key)
    this._map.set(key, entry)
  }

  /** Mark an entry as recently used (moved to the MRU end). */
  touch(key) {
    const i = this._lru.indexOf(key)
    if (i < 0) return
    if (i !== this._lru.length - 1) {
      this._lru.splice(i, 1)
      this._lru.push(key)
    }
  }

  // Iteration follows LRU recency (oldest first, MRU last), not Map insertion
  // order — touch() reorders _lru while the Map keeps its original order.
  keys() { return this._lru[Symbol.iterator]() }
  *values() { for (const key of this._lru) yield this._map.get(key) }
  *entries() { for (const key of this._lru) yield [key, this._map.get(key)] }
  [Symbol.iterator]() { return this.entries() }

  /**
   * Remove and dispose one entry. Safe to call while iterating a snapshot.
   * Returns true when an entry was removed.
   */
  delete(key) {
    const entry = this._map.get(key)
    if (entry === undefined) return false
    if (this._dispose) {
      try { this._dispose(entry, key) } catch (e) { console.warn('[LruTileStore] dispose failed:', e) }
    }
    this._map.delete(key)
    const i = this._lru.indexOf(key)
    if (i >= 0) this._lru.splice(i, 1)
    return true
  }

  /**
   * Evict entries until the store holds at most `maxSize` entries.
   *
   * @param {object} [opts]
   * @param {Set<string>} [opts.retain]  keys that must survive (current view +
   *   ancestor fallbacks). The hard bound is always enforced: if retaining them
   *   exceeds maxSize, the oldest retained entries are dropped anyway — except
   *   entries whose key is in `opts.neverEvict` (in-flight loads, whose
   *   GL resources do not exist yet).
   * @param {Set<string>} [opts.neverEvict]
   * @param {(entry: object, key: string) => boolean} [opts.isStale] extra
   *   predicate forcing eviction regardless of recency (e.g. outside the view).
   */
  prune(maxSize, { retain = null, neverEvict = null, isStale = null } = {}) {
    // Pass 1: everything explicitly stale goes first (view-exited tiles).
    if (isStale) {
      for (const key of [...this._lru]) {
        if (neverEvict?.has(key)) continue
        const entry = this._map.get(key)
        if (entry !== undefined && isStale(entry, key)) this.delete(key)
      }
    }

    // Pass 2: LRU eviction of entries not needed by the current view.
    for (const key of [...this._lru]) {
      if (this._map.size <= maxSize) break
      if (retain?.has(key)) continue
      this.delete(key)
    }

    // Pass 3: hard bound — the view itself may request more than maxSize tiles.
    // Drop the oldest entries that are not in flight.
    for (const key of [...this._lru]) {
      if (this._map.size <= maxSize) break
      if (neverEvict?.has(key)) continue
      this.delete(key)
    }
  }

  clear() {
    for (const key of [...this._lru]) this.delete(key)
    this._map.clear()
    this._lru.length = 0
  }
}
