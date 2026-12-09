// Copies the viewer payload out of the gds-lens package into dist/webview,
// which is what src/extension.cjs points the webview at.
//
// gds-lens builds two payloads. This takes inline-wasm, where the binary is
// embedded in gdstk_wasm.js, rather than the default web one that fetches a
// separate .wasm: a webview cannot reach its own asset URLs, from a Worker or
// from the main thread, so there is nothing here to fetch it with.
//
// Copying rather than reaching into node_modules/ through asWebviewUri keeps
// localResourceRoots and .vscodeignore simple: everything the webview loads
// lives under dist/, and node_modules never has to ship inside the .vsix.
//
// The copied payload is then patched for the compare-view consistency work:
//   1. gds-lens.js is rebuilt from the vendored, compare-patched readable
//      sources under vendor/gds-lens/src (per-side A/B visibility, source
//      marks on shared rows, model-driven diff sync).
//   2. gds-lens-engine.js gets the patched set_layer_visible wasm embedded
//      (source-filtered visibility via the datatype high bits), from
//      vendor/gds-lens/gds-lens-engine.inline.patched.wasm.
// The VS Code host substitution and compare.html copy below are unchanged.

import { cp, copyFile, access, rm, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { buildViewerBundle } from "./build-viewer-bundle.mjs";
import { embedWasm } from "./inline-wasm-embed.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

const pkg = dirname(require.resolve("gds-lens/package.json"));
const from = join(pkg, "dist", "inline-wasm");
const to = join(root, "dist", "webview");

try {
    await access(from);
} catch {
    console.error(
        `gds-lens has no built inline-wasm payload at ${from}.\n` +
        "Build it there first: (cd ../GDS-Lens && npm run build:wasm && npm run build)"
    );
    process.exit(1);
}

await rm(to, { recursive: true, force: true });
await cp(from, to, { recursive: true });

// Rebuild the viewer element bundle from the vendored compare-patched source.
await buildViewerBundle(join(to, "gds-lens.js"));

// Replace the engine's embedded wasm with the source-filter patched build.
const enginePath = join(to, "gds-lens-engine.js");
const engineSource = await readFile(enginePath);
const patchedWasm = await readFile(join(root, "vendor/gds-lens/gds-lens-engine.inline.patched.wasm"));
await writeFile(enginePath, embedWasm(engineSource, patchedWasm));

// The library ships a host.js implementing its ViewerHost interface for a
// plain web page: an <input type=file> for the pickers, localStorage for saved
// views, prompt() for a name. None of that is right inside a webview, where
// those services belong to the extension host, so ours replaces it. This one
// substitution is the entire VS Code-specific part of the viewer.
await copyFile(join(root, "src", "webview-host.js"), join(to, "gds-lens-host.js"));

// The comparison view's own page (see compare-provider.cjs). Copied into the
// same dist/webview/ directory rather than a second one: every script it
// loads -- the engine, the parse worker, the <gds-lens> element and
// gds-lens-host.js -- is the identical file the single-file editor loads.
// It is one <gds-lens> holding two layouts, not a second kind of viewer, so
// there is nothing here that needs its own copy of anything.
await copyFile(join(root, "src", "compare.html"), join(to, "compare.html"));

console.log(`dist/webview <- ${from} (patched viewer <- vendor/gds-lens/src, ` +
    `patched engine wasm <- vendor/gds-lens, gds-lens-host.js <- src/webview-host.js, ` +
    `compare.html <- src/)`);
