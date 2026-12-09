// Re-embeds a patched WebAssembly binary into the inline-wasm engine payload
// that gds-lens ships: gds-lens-engine.js contains one
//   function findWasmBinary(){return binaryDecode('<raw binary string>')}
// where the binary string is the wasm bytes interpreted as Latin-1 characters
// and then stored as UTF-8 (so bytes >= 0x80 survive a UTF-8 script decode as
// the same code points; binaryDecode reads charCodeAt(i) & 0xff).
//
// The extension's build copies the pristine payload from node_modules and then
// runs embedWasm() with the patched binary in vendor/gds-lens/. The viewer
// bundle itself is rebuilt separately from vendor/gds-lens/src (see
// build-viewer-bundle.mjs); this module only rewrites the engine blob.

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const MARKER = "findWasmBinary(){return binaryDecode('";

// Encode wasm bytes as the exact source bytes that should sit between the
// single quotes of the binaryDecode literal. Every byte becomes a \xHH escape,
// so the resulting engine script is pure ASCII and cannot be mangled by the
// script/worker response charset (the embedding the library itself uses relies
// on UTF-8 round-tripping high bytes; the escape form is stricter and was
// verified in-browser with the source-filter patch).
export function encodeLiteralContent(wasm) {
    return Buffer.from([...wasm].map((b) => `\\x${b.toString(16).padStart(2, "0")}`).join(""), "ascii");
}

// Locate the content span (start/end byte offsets) of the binaryDecode literal
// inside the engine source Buffer. `end` is the offset of the closing quote.
export function findLiteralSpan(engineSource) {
    const marker = Buffer.from(MARKER, "ascii");
    const start = engineSource.indexOf(marker);
    if (start < 0) throw new Error("inline engine: binaryDecode marker not found");
    const contentStart = start + marker.length;
    let i = contentStart;
    let escaped = false;
    while (i < engineSource.length) {
        const b = engineSource[i];
        if (escaped) {
            escaped = false;
            i += 1;
            continue;
        }
        if (b === 0x5c) {
            escaped = true;
            i += 1;
            continue;
        }
        if (b === 0x27) return { contentStart, quoteEnd: i };
        i += 1;
    }
    throw new Error("inline engine: closing quote of binaryDecode literal not found");
}

// Replace the embedded wasm in an engine source Buffer and return the new
// Buffer.
export function embedWasm(engineSource, wasm) {
    const span = findLiteralSpan(engineSource);
    const content = encodeLiteralContent(wasm);
    return Buffer.concat([
        engineSource.subarray(0, span.contentStart),
        content,
        engineSource.subarray(span.quoteEnd)
    ]);
}

// Reverse of the embedding for tests: evaluate the literal the same way the
// browser does (JS unescaping + charCode & 0xff) and return the wasm bytes.
export function extractEmbeddedWasm(engineSource) {
    const span = findLiteralSpan(engineSource);
    // Decode the source slice as UTF-8 text so the double-encoded high bytes
    // become their U+0080..U+00FF code points, then let JS parse the escapes.
    const literalSource = engineSource.subarray(span.contentStart, span.quoteEnd).toString("utf8");
    const binaryString = new Function(`return '${literalSource}';`)();
    const bytes = Buffer.alloc(binaryString.length);
    for (let i = 0; i < binaryString.length; i += 1) {
        bytes[i] = binaryString.charCodeAt(i) & 0xff;
    }
    return bytes;
}

async function main() {
    const [enginePath, wasmPath, outPath] = process.argv.slice(2);
    if (!enginePath || !wasmPath) {
        console.error("usage: embed-inline-wasm.mjs <engine.js> <patched.wasm> [out.js]");
        process.exit(2);
    }
    const engine = await readFile(enginePath);
    const wasm = await readFile(wasmPath);
    const patched = embedWasm(engine, wasm);
    await writeFile(outPath || enginePath, patched);
    console.log(`embedded ${wasm.length} wasm bytes into ${outPath || enginePath} (engine ${engine.length} -> ${patched.length} bytes)`);
}

const isMain = process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
    main().catch((err) => { console.error(err); process.exit(1); });
}

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
