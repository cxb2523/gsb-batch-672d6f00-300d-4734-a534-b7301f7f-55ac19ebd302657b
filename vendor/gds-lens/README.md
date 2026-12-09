# Vendored compare-view patches for gds-lens 1.8.0

The extension depends on the published `gds-lens` package (pinned in
`package-lock.json`; 1.8.0 is the latest release at the time this task was
worked on). The comparison view needs per-side layer visibility and source
marks that the 1.8.0 viewer does not provide, and the engine's
`setLayerVisible(layer, datatype, visible)` is tag-wide: with two layouts
loaded, a shared `(layer, datatype)` has two `LayerBuffer`s (one per slot,
each with a `source` field at struct offset 0 and a `visible` byte at offset
112 in the 132-byte table entry), but one call flips both.

Rather than depending on an unreleased library or regex-patching the minified
payload, this directory carries the two minimal, reproducible patches the
extension build applies:

## 1. Patched viewer sources — `src/`

A copy of the `gds-lens@1.8.0` `src/` tree with the compare layer subsystem
extended in `src/viewer.js` and `src/viewer.css`:

- Every folded compare row shows its source membership: one `A`/`B` badge for a
  layer present in only one layout, **both** badges for a shared layer.
- A shared row gets two independent `A`/`B` visibility toggles (real
  checkboxes with the library's own `slot-chip-a` / `slot-chip-b` hues).
  Single-side rows keep the original lil-gui checkbox.
- A new pure model, `src/compare-state.cjs` in the extension root (bundled
  into the viewer by esbuild and unit-tested by
  `test/unit/compare-state.test.cjs`), keeps `{ a, b }` visibility per tag,
  survives the list rebuilds caused by Load/Unload `.lyp` and reload, and
  plans the engine calls.
- Bulk All / None / Invert, category "all", Solo (with per-side snapshot
  restore) and the reload/view-state paths are all compare-aware. The
  single-layout path is unchanged and still calls the tag-wide API.
- Because the engine patch makes the per-buffer `visible` flag drive both the
  main draw and the difference mask, hiding one side removes exactly that
  side's red/green difference contribution; re-showing restores it. The diff
  is rendered per frame at the current camera, so zoom alignment is
  unchanged.

`scripts/copy-webview.mjs` runs `scripts/build-viewer-bundle.mjs`, which
bundles `vendor/gds-lens/src/gds-lens.js` with the extension's esbuild using
the same shape as the library payload (IIFE classic script, `.html`/`.css`
as text, the `gds-lens:engine` and `lil-gui-css` aliases,
`__GDS_LENS_INLINE_WASM__=true`) and writes `dist/webview/gds-lens.js`.

## 2. Patched engine wasm — `gds-lens-engine.inline.patched.wasm`

A rebuilt `gds-lens` inline engine whose `set_layer_visible` wasm function
(function index 692 in the inline build; see `set-layer-visible.wat` for the
exact patched WAT) decodes an optional source filter from the high bits of
the integer `datatype` argument:

```
datatypeArg = (realDatatype & 0xffff) | (sourceFilter << 16)
sourceFilter = 0  -> every LayerBuffer with the tag   (original behaviour)
sourceFilter = 1  -> slot A (LayerBuffer.source === 0)
sourceFilter = 2  -> slot B (LayerBuffer.source === 1)
```

The third (`bool`) argument is still the plain 0/1 visibility value; embind
coerces booleans, which is why the filter travels through the integer
datatype channel instead. The patched function only changes which table
entries receive the visibility byte; the tag-keyed descriptor update is kept
for unfiltered calls only.

The binary was produced with wabt 1.0.36
(`wasm2wat gds-lens-engine.js`'s embedded wasm → edit function 692 →
`wat2wasm`). The build re-embeds this wasm into the copied
`dist/webview/gds-lens-engine.js` via
`scripts/inline-wasm-embed.mjs` (every byte as a pure-ASCII `\xHH` escape
inside the `binaryDecode('...')` literal, so script/worker charset cannot
mangle it). `test/unit/inline-wasm-embed.test.cjs` verifies the embed/extract
round-trip is byte-identical.

The parse Worker is unaffected: it only uses `parseGdsToLayers` and the
engine script is concatenated into the inlined `#workerBundle` exactly as
before.

## Verification performed

- `npm run lint -- --max-warnings=0` — clean.
- `npm test` (runs `npm run compile` first) — 45/45 unit tests pass,
  including the new compare-state and embed tests and the existing extension
  host/shortcuts/live-server/display-prefs suites (the Windows-only
  `Uri.fsPath` stub fix in `test/unit/vscode-stub.cjs` makes the host tests
  runnable on win32; CI on Linux is unaffected).
- A local Playwright/Chromium harness drove the built panel with two
  generated layouts (shared tags 1/2/5, A-only 3, B-only 4):
  - 21/21 acceptance checks: source marks, dual toggles, single-side hide
    syncing its red diff (4061 → 53 red pixels; restored to 4061), shared
    A-side hide removing the red bands (7772 → 0) while B remains,
    both-sides-off drawing nothing, zoomed alignment (44520 red pixels framed
    on the layer; 0 after hide), LYP colors applied identically to both
    sources of shared tags and fully reverted on unload with no palette
    residue, and 50 toggle/LYP cycles with DOM counts (338 elements / 5 rows
    / 6 side toggles) and JS heap (9.5 MB → 9.5 MB) stable and zero page
    errors.
  - An integration run against the actual `dist/webview/compare.html` with
    the real `src/webview-host.js` and an `acquireVsCodeApi` stub (plus the
    same base64 `#workerBundle` the extension injects) passed 8/8, including
    the `ready`/pane routing/file labels, the `lypLoaded` protocol coloring
    both sources, and the `unloadLypFile` bridge message.
- The single-layout path was smoke-tested separately: no chips/toggles, the
  original Compare folder absent, native checkbox drives the engine.
