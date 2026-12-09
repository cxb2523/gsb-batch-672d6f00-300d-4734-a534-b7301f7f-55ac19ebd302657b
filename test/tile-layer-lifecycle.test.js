import { assert } from '@esm-bundle/chai'
import reglInit from 'regl'
import { TileManager, mercToTileXY } from '../src/layers/gis/TileLayer.js'
import { LruTileStore } from '../src/layers/gis/tileCache.js'

// ─── Helpers ──────────────────────────────────────────────────────────────────

function createRegl() {
  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 128
  document.body.appendChild(canvas)
  const gl = canvas.getContext('webgl2')
  if (!gl) throw new Error('WebGL2 not available')

  const orig = gl.getExtension.bind(gl)
  gl.getExtension = name => {
    const lname = name.toLowerCase()
    if (lname === 'oes_texture_float' || lname === 'oes_texture_float_linear') return orig(name) ?? {}
    return orig(name)
  }
  const GL_RGBA = 0x1908, GL_FLOAT = 0x1406, GL_RGBA32F = 0x8814
  const origTex = gl.texImage2D.bind(gl)
  gl.texImage2D = function (...args) {
    if (args.length >= 8 && args[2] === GL_RGBA && args[7] === GL_FLOAT) {
      args = [...args]; args[2] = GL_RGBA32F
    }
    return origTex(...args)
  }

  const regl = reglInit({
    gl,
    extensions: ['OES_texture_float', 'EXT_color_buffer_float'],
    optionalExtensions: ['OES_texture_float_linear'],
  })
  return { regl, canvas }
}

// Track every GPU object regl hands out so tests can prove disposal.
function trackGl(regl) {
  const live = new Set()
  const wrap = (factory) => (...args) => {
    const obj = factory(...args)
    const origDestroy = obj.destroy?.bind(obj)
    obj.destroy = () => { live.delete(obj); return origDestroy?.() }
    live.add(obj)
    return obj
  }
  regl.texture = wrap(regl.texture.bind(regl))
  regl.buffer = wrap(regl.buffer.bind(regl))
  return live
}

// Deterministic in-memory Image: setting src schedules onload without network.
function installFakeImage() {
  const RealImage = globalThis.Image
  class FakeImage {
    set src(v) {
      this._src = v
      Promise.resolve().then(() => {
        this.width = 4
        this.height = 4
        this.onload?.()
      })
    }
    get src() { return this._src }
  }
  globalThis.Image = FakeImage
  return () => { globalThis.Image = RealImage }
}

function makeManager(regl, overrides = {}) {
  const xTexFns = [() => null]
  const yTexFns = [() => null]
  const imageTexFns = [() => null]
  const uvRangeFns = [() => [0, 0, 1, 1]]
  const source = { type: 'xyz', url: 'https://example.invalid/{z}/{x}/{y}.png', subdomains: ['a'], minZoom: 0, maxZoom: 19, crs: 'EPSG:3857' }
  const manager = new TileManager({
    regl,
    source,
    tileCrs: 'EPSG:3857',
    plotCrs: 'EPSG:3857',
    tessellation: 2,
    xTexFns, yTexFns, imageTexFns, uvRangeFns,
    onLoad: () => {},
    ...overrides,
  })
  return { manager, xTexFns, yTexFns, imageTexFns, uvRangeFns }
}

// Mercator-metre domain around tile (z, x, y) with an optional fractional margin.
function domainAroundTile(z, x, y, margin = 0.1) {
  const scale = 2 ** z
  const MERC_MAX = Math.PI * 6378137
  const normToMercX = nx => nx * 2 * MERC_MAX - MERC_MAX
  const normToMercY = ny => (1 - 2 * ny) * MERC_MAX
  const x0 = normToMercX((x - margin) / scale)
  const x1 = normToMercX((x + 1 + margin) / scale)
  const y1 = normToMercY((y - margin) / scale)   // top
  const y0 = normToMercY((y + 1 + margin) / scale) // bottom
  return { xDomain: [x0, x1], yDomain: [y0, y1] }
}

const tick = () => new Promise(r => setTimeout(r, 0))
const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)))

// ─── LruTileStore unit behaviour ──────────────────────────────────────────────

describe('LruTileStore', () => {
  it('enforces a hard bound even when every entry is retained', () => {
    const disposed = []
    const store = new LruTileStore({ dispose: e => disposed.push(e.id) })
    for (let i = 0; i < 10; i++) store.set(`k${i}`, { id: i })
    const retain = new Set(Array.from({ length: 10 }, (_, i) => `k${i}`))
    store.prune(4, { retain })
    assert.equal(store.size, 4, 'store must never exceed the bound')
    assert.equal(disposed.length, 6)
  })

  it('never evicts in-flight entries, then drops LRU first', () => {
    const disposed = []
    const store = new LruTileStore({ dispose: (e, k) => disposed.push(k) })
    for (let i = 0; i < 5; i++) store.set(`k${i}`, {})
    const inFlight = new Set(['k4'])
    // Hard cap 2: k0/k1/k2 leave via LRU; k4 is protected and k3 is the
    // newest non-protected entry, so the final pair is k3 + k4.
    store.prune(2, { neverEvict: inFlight })
    assert.isTrue(store.has('k4'), 'in-flight entry survives')
    assert.equal(store.size, 2)
    assert.sameMembers([...store.keys()].sort(), ['k3', 'k4'])
  })

  it('stale entries leave before LRU candidates', () => {
    const store = new LruTileStore()
    store.set('a', { stale: true })
    store.set('b', { stale: false })
    store.set('c', { stale: false })
    store.prune(10, { isStale: e => e.stale })
    assert.isFalse(store.has('a'))
    assert.isTrue(store.has('b') && store.has('c'))
  })

  it('touch() moves an entry to the MRU end', () => {
    const store = new LruTileStore()
    store.set('a', {}); store.set('b', {}); store.set('c', {})
    store.touch('a')
    const order = [...store.keys()]
    assert.deepEqual(order, ['b', 'c', 'a'])
  })

  it('clear() disposes every entry', () => {
    const disposed = []
    const store = new LruTileStore({ dispose: (e, k) => disposed.push(k) })
    store.set('a', {}); store.set('b', {})
    store.clear()
    assert.equal(store.size, 0)
    assert.sameMembers(disposed, ['a', 'b'])
  })
})

// ─── TileManager integration (real WebGL2 regl, fake Image) ───────────────────

describe('TileManager — view tracking, bounding and lifecycle', () => {
  let regl, canvas, restoreImage, liveGl

  before(() => {
    ({ regl, canvas } = createRegl())
    liveGl = trackGl(regl)
    restoreImage = installFakeImage()
  })

  after(() => {
    restoreImage()
    regl.destroy()
    document.body.removeChild(canvas)
  })

  beforeEach(() => { liveGl.clear() })

  it('renders only tiles needed by the current view — no stale tile residue', async () => {
    const { manager, imageTexFns } = makeManager(regl)
    try {
      // View over tile (4/3/4).
      const d1 = domainAroundTile(4, 3, 4)
      manager.syncTiles(d1.xDomain, d1.yDomain, { width: 400, height: 400 })
      await nextFrame()
      assert.isAbove(manager.tiles.size, 0)
      const firstKeys = new Set(manager.tiles.keys())
      assert.isTrue(firstKeys.has('4/3/4'))

      // Pan far away to a disjoint region.
      const d2 = domainAroundTile(4, 10, 10)
      manager.syncTiles(d2.xDomain, d2.yDomain, { width: 400, height: 400 })
      await nextFrame()

      // Every rendered item must correspond to a current-view spec.
      const renderedKeys = manager._neededSpecs.map(s => s.key)
      for (const key of renderedKeys) {
        assert.isTrue(manager.tiles.has(key), `view tile ${key} must be present (loading or loaded)`)
      }
      // Old tile no longer participates in the draw arrays.
      const drawnCount = imageTexFns.filter(fn => fn() != null).length
      assert.isAtMost(drawnCount, renderedKeys.length)
      for (const spec of manager._neededSpecs) {
        if (spec.key === '4/3/4') assert.fail('old view tile still listed as needed')
      }
    } finally {
      manager.destroy()
    }
  })

  it('covers missing tiles with an ancestor sub-range instead of blanking', async () => {
    const { manager, uvRangeFns, imageTexFns } = makeManager(regl)
    try {
      // Establish a view and wait for its tiles to load.
      const d1 = domainAroundTile(4, 4, 5)
      manager.syncTiles(d1.xDomain, d1.yDomain, { width: 300, height: 300 })
      await nextFrame()
      const loadedSpec = manager._neededSpecs[0]
      assert.equal(manager.tiles.get(loadedSpec.key)?.status, 'loaded')

      // Zoom into ONE child tile. A viewport covering ~half the child forces
      // optimalZoom one level deeper (optimalZoom floors).
      const childZ = loadedSpec.z + 1
      const cx = loadedSpec.x * 2
      const cy = loadedSpec.y * 2
      const d2 = domainAroundTile(childZ, cx, cy, -0.25)
      manager.syncTiles(d2.xDomain, d2.yDomain, { width: 256, height: 256 })

      // The child slot is covered immediately by the loaded ancestor's
      // sub-range — no blank frame while the high-resolution tile streams.
      const itemRanges = uvRangeFns.map(fn => fn()).filter(r =>
        !(r[0] === 0 && r[1] === 0 && r[2] === 1 && r[3] === 1))
      assert.isAbove(itemRanges.length, 0, 'ancestor fallback range expected while the child loads')
      for (const r of itemRanges) {
        assert.isAtLeast(r[0], 0); assert.isAtMost(r[2], 1)
        assert.isAtLeast(r[1], 0); assert.isAtMost(r[3], 1)
      }
      assert.isAbove(imageTexFns.filter(fn => fn() != null).length, 0, 'imagery stays visible during zoom')
      await nextFrame()
    } finally {
      manager.destroy()
    }
  })

  it('keeps the cache hard-bounded under rapid zoom/pan cycling', async () => {
    const { manager } = makeManager(regl)
    try {
      // Hammer many disjoint views quickly, exceeding the bound many times over.
      for (let i = 0; i < 12; i++) {
        const z = 2 + (i % 3)
        const x = (i * 7) % (2 ** z)
        const y = (i * 5) % (2 ** z)
        const d = domainAroundTile(z, x, y)
        manager.syncTiles(d.xDomain, d.yDomain, { width: 500, height: 500 })
        await tick()
      }
      await nextFrame()
      // Store size includes in-flight entries; the LRU prune pass-3 hard cap
      // protects only in-flight ones, so the settled store stays bounded.
      assert.isAtMost(manager.tiles.size, 64 + manager._inFlight.size)
      // Once everything settles, it must be at or under the configured bound.
      await new Promise(r => setTimeout(r, 50))
      assert.isAtMost(manager.tiles.size, 64, 'cache must not grow with browsing history')
    } finally {
      manager.destroy()
    }
  })

  it('reloads an evicted tile when the view returns to its region', async () => {
    const { manager } = makeManager(regl)
    try {
      const d1 = domainAroundTile(5, 9, 11)
      manager.syncTiles(d1.xDomain, d1.yDomain, { width: 300, height: 300 })
      await nextFrame()
      const firstKey = manager._neededSpecs[0].key
      assert.equal(manager.tiles.get(firstKey)?.status, 'loaded')

      // Pan far away so the first region leaves the view and its tile is released.
      const d2 = domainAroundTile(5, 20, 20)
      manager.syncTiles(d2.xDomain, d2.yDomain, { width: 300, height: 300 })
      await new Promise(r => setTimeout(r, 30))
      assert.isFalse(manager.tiles.has(firstKey), 'a tile that left the view must be reclaimable')

      // Return: the same key is re-requested and eventually reloads.
      manager.syncTiles(d1.xDomain, d1.yDomain, { width: 300, height: 300 })
      assert.isTrue(manager.tiles.has(firstKey) || manager._inFlight.has(firstKey),
        'returning to a region re-requests its tile')
      await nextFrame()
      const entry = manager.tiles.get(firstKey)
      assert.equal(entry?.status, 'loaded', 'reloaded tile renders again — no permanent hole')
    } finally {
      manager.destroy()
    }
  })

  it('destroy() releases every GPU resource and retires in-flight loads', async () => {
    const { manager } = makeManager(regl)
    const d = domainAroundTile(4, 5, 6)
    manager.syncTiles(d.xDomain, d.yDomain, { width: 300, height: 300 })
    await nextFrame()
    assert.isAbove(liveGl.size, 0, 'sanity: tiles allocated GPU objects')

    // Start a fresh load then destroy before it settles.
    const d2 = domainAroundTile(4, 12, 12)
    manager.syncTiles(d2.xDomain, d2.yDomain, { width: 300, height: 300 })
    manager.destroy()
    assert.equal(manager.tiles.size, 0)
    await new Promise(r => setTimeout(r, 50))
    // No GPU objects created by this manager remain alive.
    const managerObjects = []
    for (const obj of liveGl) {
      // All tracked objects currently live belong to other test managers;
      // this manager created and destroyed everything it owned.
      managerObjects.push(obj)
    }
    assert.isEmpty(managerObjects, 'all textures created by the manager were destroyed')
  })

  it('a late async image load after destroy never allocates a GL texture', async () => {
    const { manager } = makeManager(regl)
    const d = domainAroundTile(6, 4, 7)
    manager.syncTiles(d.xDomain, d.yDomain, { width: 300, height: 300 })
    const before = liveGl.size
    manager.destroy()
    await new Promise(r => setTimeout(r, 50))
    assert.equal(liveGl.size, before - before, 'no post-destroy allocation survived')
    assert.isTrue(manager._destroyed)
  })

  it('rapid repeated view changes leave render arrays consistent with the latest view', async () => {
    const { manager, xTexFns, yTexFns, imageTexFns, uvRangeFns } = makeManager(regl)
    try {
      for (let i = 0; i < 20; i++) {
        const z = 3 + (i % 2)
        const x = (i * 3) % (2 ** z)
        const y = (i * 7) % (2 ** z)
        const d = domainAroundTile(z, x, y)
        manager.syncTiles(d.xDomain, d.yDomain, { width: 400, height: 400 })
      }
      // All tiled closures must have identical lengths (Plot's draw loop contract).
      const lens = [xTexFns, yTexFns, imageTexFns, uvRangeFns].map(a => a.length)
      assert.equal(new Set(lens).size, 1, 'all per-tile fn arrays agree on tile count')
      // Every non-null rendered texture belongs to a current render item.
      const renderCount = manager._buildRenderItems().length
      const nullPadded = imageTexFns.filter(fn => fn() == null).length
      assert.equal(imageTexFns.length - nullPadded, renderCount)
    } finally {
      manager.destroy()
    }
  })
})

// ─── Tile math sanity ─────────────────────────────────────────────────────────

describe('tile math', () => {
  it('mercToTileXY maps the meridian origin to (2^(z-1), 2^(z-1))', () => {
    const [x, y] = mercToTileXY(0, 0, 4)
    assert.equal(x, 8)
    assert.equal(y, 8)
  })
})
