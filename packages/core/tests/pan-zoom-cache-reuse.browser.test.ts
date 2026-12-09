/**
 * Regression tests: pan/zoom gestures must reuse the scene cache.
 *
 * `use-pan-zoom` writes pointer info to the interaction state on EVERY
 * pointermove (`setInteractionState({ pointer })`), and the store emits
 * an 'interaction' event per call. The renderer must invalidate the
 * scene cache only on mode *transitions* (and other static-relevant
 * changes), not on every emission — otherwise every pointermove during
 * a drag-pan (or even an idle hover) forces a full re-rasterization and
 * the tier-1/tier-2 cache-reuse paths never fire.
 */
import { describe, expect, test } from 'vitest'
import { createRenderer } from '../src/render'
import { createCanvasStore } from '../src/store'
import { type Node, asClientId, asEdgeId, asNodeId } from '../src/types'

const makeCanvases = (w = 800, h = 600) => {
  const staticCanvas = document.createElement('canvas')
  const interactiveCanvas = document.createElement('canvas')
  staticCanvas.style.width = `${w}px`
  staticCanvas.style.height = `${h}px`
  interactiveCanvas.style.width = `${w}px`
  interactiveCanvas.style.height = `${h}px`
  document.body.appendChild(staticCanvas)
  document.body.appendChild(interactiveCanvas)
  return { staticCanvas, interactiveCanvas, w, h }
}

const cleanup = (...els: HTMLElement[]) => {
  for (const el of els) el.remove()
}

const waitFrame = (): Promise<void> =>
  new Promise(resolve => requestAnimationFrame(() => resolve()))

const rectNode = (id: string, overrides: Partial<Node> = {}): Node => ({
  id: asNodeId(id),
  type: 'rect',
  x: 100,
  y: 100,
  w: 200,
  h: 100,
  angle: 0,
  z: 0,
  groups: [],
  ...overrides,
})

const pointerMove = (store: ReturnType<typeof createCanvasStore>, x: number, y: number): void => {
  // Mirrors use-pan-zoom's updatePointerInfo: pointer-only patch, mode untouched.
  store.setInteractionState({
    pointer: { worldX: x, worldY: y, screenX: x, screenY: y, pointerType: 'mouse' },
  })
}

describe('pan/zoom cache reuse (regression)', () => {
  test('pointer-drag pan: per-move pointer emissions do not force full re-renders', async () => {
    const { staticCanvas, interactiveCanvas } = makeCanvases()
    const store = createCanvasStore({ clientId: asClientId('u-test') })
    const renderer = createRenderer({
      store,
      staticCanvas,
      interactiveCanvas,
      width: 800,
      height: 600,
    })
    store.addNode(rectNode('n-1'))
    renderer.start()
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')

    // Gesture start: mode flips to 'panning' — one full re-render is
    // expected here (swaps custom-node overlays to canvas fallback).
    store.setInteractionState({ mode: 'panning' })
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')

    // Mid-gesture frames: pointermove updates pointer info (interaction
    // event, mode unchanged) + a small camera pan. The cache must serve
    // these as 1:1 blits — a 'full' here means the cache was wrongly
    // invalidated by the pointer emission.
    for (let i = 1; i <= 5; i++) {
      pointerMove(store, 400 + i, 300 + i)
      const cam = store.getCamera()
      store.setCamera({ ...cam, x: cam.x + 4, y: cam.y + 2 })
      await waitFrame()
      await waitFrame()
      expect(renderer.getLastDrawPath()).toBe('present')
    }

    renderer.dispose()
    cleanup(staticCanvas, interactiveCanvas)
  })

  test('rapid reverse zoom and zoom-with-pan keep reusing the cache', async () => {
    const { staticCanvas, interactiveCanvas } = makeCanvases()
    const store = createCanvasStore({ clientId: asClientId('u-test') })
    const renderer = createRenderer({
      store,
      staticCanvas,
      interactiveCanvas,
      width: 800,
      height: 600,
    })
    store.addNode(rectNode('n-1'))
    renderer.start()
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')

    store.setInteractionState({ mode: 'zooming' })
    // Zoom in a step → scaled blit off the idle cache.
    let cam = store.getCamera()
    store.setCamera({ ...cam, z: cam.z * 1.2 })
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('scaled')

    // Immediately reverse: zoom back out THROUGH the cache's native
    // zoom without the gesture ever idling. Every step must still be
    // served from the same cache (scaled blit or 1:1 present) — a
    // 'full' here means the reversal dropped the cache.
    cam = store.getCamera()
    store.setCamera({ ...cam, z: cam.z / 1.2 / 1.1 }) // ≈ 0.91 of the cache zoom
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('scaled')

    // Zoom back in while simultaneously panning (pinch-style: x, y, z
    // all change in one camera write). The pan stays well inside the
    // cache margin, so the scaled-blit tier still covers the viewport.
    cam = store.getCamera()
    store.setCamera({ x: cam.x + 40, y: cam.y + 30, z: cam.z * 1.05 })
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('scaled')

    // Gesture ends → exactly one full re-render snaps the scene crisp.
    store.setInteractionState({ mode: 'idle' })
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')

    renderer.dispose()
    cleanup(staticCanvas, interactiveCanvas)
  })

  test('idle hover: pointer-only emissions do not invalidate the scene cache', async () => {
    const { staticCanvas, interactiveCanvas } = makeCanvases()
    const store = createCanvasStore({ clientId: asClientId('u-test') })
    const renderer = createRenderer({
      store,
      staticCanvas,
      interactiveCanvas,
      width: 800,
      height: 600,
    })
    store.addNode(rectNode('n-1'))
    renderer.start()
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')

    // Hovering (mode stays 'idle') must not stale the cache.
    for (let i = 1; i <= 5; i++) {
      pointerMove(store, 100 + i * 10, 100 + i * 10)
      await waitFrame()
    }
    // A subsequent tiny camera pan is a pure blit iff the cache survived.
    const cam = store.getCamera()
    store.setCamera({ ...cam, x: cam.x + 3 })
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('present')

    renderer.dispose()
    cleanup(staticCanvas, interactiveCanvas)
  })

  test('dense scene: continuous pan stays on the blit tier (per-frame cost is O(1))', async () => {
    const { staticCanvas, interactiveCanvas } = makeCanvases(1200, 800)
    const store = createCanvasStore({ clientId: asClientId('u-test') })
    // ~4k visible-ish nodes — enough that a full re-rasterization is
    // measurably expensive and would dominate every pan frame.
    store.batch(() => {
      for (let i = 0; i < 4000; i++) {
        store.addNode(
          rectNode(`n-${i}`, {
            x: (i % 80) * 40,
            y: Math.floor(i / 80) * 40,
            w: 30,
            h: 30,
          }),
        )
      }
    })
    const renderer = createRenderer({
      store,
      staticCanvas,
      interactiveCanvas,
      width: 1200,
      height: 800,
    })
    renderer.start()
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')

    // Gesture start: exactly one full re-render (mode transition).
    store.setInteractionState({ mode: 'panning' })
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')
    const fullRenderMs = renderer.stats().lastMs

    // 20 mid-gesture frames, each: pointermove (pointer-info emission)
    // + a small camera pan. None may fall back to a full re-render.
    let panFramesMs = 0
    let fullCount = 0
    for (let i = 1; i <= 20; i++) {
      pointerMove(store, 500 + i * 3, 400 + i * 2)
      const cam = store.getCamera()
      store.setCamera({ ...cam, x: cam.x + 6, y: cam.y + 3 })
      await waitFrame()
      await waitFrame()
      const path = renderer.getLastDrawPath()
      if (path === 'full') fullCount++
      else panFramesMs += renderer.stats().lastMs
      expect(path).toBe('present')
    }
    expect(fullCount).toBe(0)
    // The blit tier is O(1) in scene size: a full re-render of this
    // scene walks + paints thousands of nodes, a present blits one
    // bitmap. Keep the gate generous (headless swiftshader variance)
    // while still catching a regression to per-frame rasterization.
    const avgPanMs = panFramesMs / 20
    expect(avgPanMs).toBeLessThan(Math.max(8, fullRenderMs / 2))

    renderer.dispose()
    cleanup(staticCanvas, interactiveCanvas)
  })

  test('edge-midpoint drag: draft start/end invalidates, mid-drag moves do not', async () => {
    const { staticCanvas, interactiveCanvas } = makeCanvases()
    const store = createCanvasStore({ clientId: asClientId('u-test') })
    const renderer = createRenderer({
      store,
      staticCanvas,
      interactiveCanvas,
      width: 800,
      height: 600,
    })
    const a = rectNode('n-a', { x: 50, y: 50, w: 80, h: 60 })
    const b = rectNode('n-b', { x: 400, y: 300, w: 80, h: 60 })
    store.addNode(a)
    store.addNode(b)
    store.addEdge({
      id: asEdgeId('e-1'),
      source: { nodeId: a.id, localOffset: { x: 40, y: 30 } },
      target: { nodeId: b.id, localOffset: { x: 40, y: 30 } },
      pathStyle: 'bezier',
      z: 0,
      groups: [],
    })
    renderer.start()
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')

    // Midpoint gesture starts (mode stays 'idle' — the gesture hook only
    // writes midpointDraft). The static cache MUST rebuild once so the
    // committed-geometry edge is dropped from it (the interactive layer
    // paints the draft instead) — otherwise the old edge ghosts.
    store.setInteractionState({
      midpointDraft: {
        edgeId: asEdgeId('e-1'),
        control: [
          { x: 200, y: 100 },
          { x: 300, y: 200 },
        ],
      },
    })
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')

    // Mid-drag control updates: draft-only, static cache unaffected.
    // Probe with a tiny camera pan afterwards — it blits ('present')
    // iff the cache survived the draft emissions.
    store.setInteractionState({
      midpointDraft: {
        edgeId: asEdgeId('e-1'),
        control: [
          { x: 210, y: 110 },
          { x: 310, y: 210 },
        ],
      },
    })
    await waitFrame()
    const cam = store.getCamera()
    store.setCamera({ ...cam, x: cam.x + 3 })
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('present')

    // Gesture ends (commit path fires resetInteractionState): the static
    // cache rebuilds with the edge back in the committed scene.
    store.resetInteractionState()
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')

    renderer.dispose()
    cleanup(staticCanvas, interactiveCanvas)
  })

  test('drag gesture: per-move dragDelta emissions do not force full re-renders', async () => {
    const { staticCanvas, interactiveCanvas } = makeCanvases()
    const store = createCanvasStore({ clientId: asClientId('u-test') })
    const renderer = createRenderer({
      store,
      staticCanvas,
      interactiveCanvas,
      width: 800,
      height: 600,
    })
    store.addNode(rectNode('n-1'))
    renderer.start()
    await waitFrame()
    await waitFrame()

    // Drag start: one full re-render (excluded set changes).
    store.setInteractionState({
      mode: 'dragging',
      draggedIds: [asNodeId('n-1')],
      dragOriginals: [{ id: asNodeId('n-1'), x: 100, y: 100, w: 200, h: 100, angle: 0 }],
      dragDelta: { x: 0, y: 0 },
    })
    await waitFrame()
    await waitFrame()
    expect(renderer.getLastDrawPath()).toBe('full')

    // Mid-drag: dragDelta updates every pointermove. The static layer
    // doesn't depend on dragDelta (the dragged node is excluded and
    // painted on the interactive layer), so the cache must survive —
    // probed via a tiny camera pan, which blits iff the cache is valid.
    for (let i = 1; i <= 4; i++) {
      store.setInteractionState({ dragDelta: { x: i * 5, y: i * 3 } })
      await waitFrame()
      const cam = store.getCamera()
      store.setCamera({ ...cam, x: cam.x + 2 })
      await waitFrame()
      await waitFrame()
      expect(renderer.getLastDrawPath()).toBe('present')
    }

    renderer.dispose()
    cleanup(staticCanvas, interactiveCanvas)
  })
})
