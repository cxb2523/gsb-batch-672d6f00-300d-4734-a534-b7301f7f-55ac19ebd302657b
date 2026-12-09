import { assert } from '@esm-bundle/chai'
import { Plot } from '../src/index.js'

const WIDTH = 400
const HEIGHT = 300

function makeContainer() {
  const el = document.createElement('div')
  el.style.width = `${WIDTH}px`
  el.style.height = `${HEIGHT}px`
  el.style.position = 'absolute'
  el.style.left = '-9999px'
  document.body.appendChild(el)
  return el
}

// Deterministic in-memory images: no network dependency.
function installFakeImage() {
  const RealImage = globalThis.Image
  let loads = 0
  class FakeImage {
    set src(v) {
      this._src = v
      loads++
      Promise.resolve().then(() => {
        this.width = 8
        this.height = 8
        this.onload?.()
      })
    }
    get src() { return this._src }
  }
  globalThis.Image = FakeImage
  return {
    restore: () => { globalThis.Image = RealImage },
    loadCount: () => loads,
  }
}

function tileLayer(url) {
  return {
    tile: {
      source: { xyz: { url, subdomains: ['a'], minZoom: 0, maxZoom: 8, crs: 'EPSG:3857' } },
      plotCrs: 'EPSG:3857',
      tessellation: 2,
    },
  }
}

function configWith(url) {
  return {
    layers: [tileLayer(url)],
    axes: {
      xaxis_bottom: { min: -2000000, max: 2000000 },
      yaxis_left: { min: -2000000, max: 2000000 },
    },
  }
}

// Plot only runs _initialize() once a data object exists; tile layers carry no
// data themselves, so an empty data group is sufficient.
function updateWith(plot, url) {
  return plot.update({ data: {}, config: configWith(url) })
}

// Wait until the tile manager reports at least one loaded tile, or time out.
async function waitForTiles(plot, { timeout = 2000 } = {}) {
  const start = performance.now()
  while (performance.now() - start < timeout) {
    const layer = plot._layers.find(l => l.type?.name === 'tile')
    const manager = layer?._tileManager?.manager
    if (manager && [...manager.tiles.values()].some(t => t.status === 'loaded')) return manager
    await new Promise(r => setTimeout(r, 20))
  }
  return null
}

describe('Plot — tile source switching lifecycle', () => {
  let container, plot, fakeImage

  beforeEach(() => {
    container = makeContainer()
    fakeImage = installFakeImage()
    plot = new Plot(container)
  })

  afterEach(() => {
    plot.destroy()
    document.body.removeChild(container)
    fakeImage.restore()
  })

  it('rebuilding with a new tile source destroys the previous tile manager and its GL textures', async () => {
    await updateWith(plot, 'https://a.example.invalid/{z}/{x}/{y}.png')
    const firstManager = await waitForTiles(plot)
    assert.isNotNull(firstManager, 'first source loaded tiles')
    const firstLayer = plot._layers.find(l => l.type?.name === 'tile')
    assert.isFunction(firstLayer._onDestroy)

    const firstTextureCount = [...firstManager.tiles.values()]
      .filter(t => t.status === 'loaded').length
    assert.isAbove(firstTextureCount, 0)

    // Switch source — structural change triggers a full _initialize() rebuild.
    await updateWith(plot, 'https://b.other.invalid/{z}/{x}/{y}.png')
    const secondManager = await waitForTiles(plot)
    assert.isNotNull(secondManager, 'second source loaded tiles')
    assert.notStrictEqual(secondManager, firstManager)

    // The retired manager must be fully torn down: empty store, destroyed flag
    // set, in-flight loads retired so their late responses cannot allocate GL.
    assert.equal(firstManager.tiles.size, 0, 'old manager released every tile')
    assert.isTrue(firstManager._destroyed, 'old manager marked destroyed')
    assert.equal(firstManager._inFlight.size, 0, 'old manager retired all in-flight loads')

    // The new layer owns a fresh manager reachable through its destroy hook.
    const secondLayer = plot._layers.find(l => l.type?.name === 'tile')
    assert.isFunction(secondLayer._onDestroy)
    assert.isAbove([...secondManager.tiles.values()].filter(t => t.status === 'loaded').length, 0)
  })

  it('rapid repeated source switches never leave a stale manager alive', async () => {
    const managers = []
    await updateWith(plot, 'https://s0.invalid/{z}/{x}/{y}.png')
    for (let i = 1; i < 6; i++) {
      await updateWith(plot, `https://s${i}.invalid/{z}/{x}/{y}.png`)
      const manager = plot._layers.find(l => l.type?.name === 'tile')?._tileManager?.manager
      if (manager) managers.push(manager)
    }
    await waitForTiles(plot)
    // Every manager but the current one is retired.
    const current = plot._layers.find(l => l.type?.name === 'tile')?._tileManager?.manager
    for (const m of managers) {
      if (m === current) continue
      assert.isTrue(m._destroyed, 'superseded manager is destroyed')
      assert.equal(m.tiles.size, 0, 'superseded manager holds no tiles')
    }
    // The live manager is bounded regardless of how many sources cycled through.
    assert.isAtMost(current.tiles.size, 64 + current._inFlight.size)
  })

  it('plot.destroy() releases the live tile manager', async () => {
    await updateWith(plot, 'https://d.invalid/{z}/{x}/{y}.png')
    const manager = await waitForTiles(plot)
    assert.isNotNull(manager)
    plot.destroy()
    assert.isTrue(manager._destroyed)
    assert.equal(manager.tiles.size, 0)
  })
})
