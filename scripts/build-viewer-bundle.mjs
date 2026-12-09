// Rebuilds the <gds-lens> viewer bundle (dist/webview/gds-lens.js) from the
// vendored, compare-patched sources under vendor/gds-lens/src.
//
// The published gds-lens 1.8.0 bundle ships the compare layer panel with a single
// tag-wide visibility checkbox per folded row and no A/B mark on shared rows;
// this extension needs per-side visibility and source marks that stay in sync
// with the difference highlight (see src/compare-state.cjs and the patched
// engine wasm embedded by inline-wasm-embed.mjs). Rather than regex-patching the
// minified payload, the patched readable source is vendored here and bundled
// with the same shape the library's own build uses: IIFE classic script,
// HTML/CSS imported as text, the engine factory alias and the lil-gui CSS alias.
//
// Runs as part of `npm run build:webview` (see scripts/copy-webview.mjs).
import { build } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Resolve the package payload's engine shim and lil-gui stylesheet from the
// extension's installed dependencies (gds-lens is pinned in package-lock;
// lil-gui is a devDependency used only by this rebuild).
const engineSource = resolve(root, "node_modules/gds-lens/src/engine-source.js");
const lilGuiCss = resolve(root, "node_modules/lil-gui/dist/lil-gui.css");

export async function buildViewerBundle(outfile = join(root, "dist/webview/gds-lens.js")) {
    await build({
        entryPoints: [join(root, "vendor/gds-lens/src/gds-lens.js")],
        outfile,
        bundle: true,
        format: "iife",
        target: "es2022",
        minify: false,
        sourcemap: false,
        legalComments: "none",
        define: {
            // The inline-wasm payload embeds the binary in gds-lens-engine.js;
            // gds-lens.js only uses this for its UTF-8 warning guard.
            __GDS_LENS_INLINE_WASM__: "true"
        },
        loader: {
            ".html": "text",
            ".css": "text"
        },
        alias: {
            "gds-lens:engine": engineSource,
            "lil-gui-css": lilGuiCss
        },
        logLevel: "info"
    });
    return outfile;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
    buildViewerBundle().then((out) => console.log("viewer bundle built ->", out)).catch((err) => {
        console.error(err);
        process.exit(1);
    });
}
