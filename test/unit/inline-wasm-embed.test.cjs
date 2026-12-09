// Guards the build glue in scripts/inline-wasm-embed.mjs: the patched engine
// wasm must be embeddable into the pristine inline engine and extracted
// byte-identically (this is what `npm run build:webview` ships).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..', '..');

test('inline-wasm embed/extract round-trips the patched wasm into the shipped engine', async () => {
    const enginePath = path.join(REPO, 'node_modules/gds-lens/dist/inline-wasm/gds-lens-engine.js');
    const wasmPath = path.join(REPO, 'vendor/gds-lens/gds-lens-engine.inline.patched.wasm');
    if (!fs.existsSync(enginePath) || !fs.existsSync(wasmPath)) {
        // Dependencies/vendor payload may be absent in a sparse checkout; skip
        // rather than fail the unit suite.
        return;
    }
    const { embedWasm, extractEmbeddedWasm } = await import('../../scripts/inline-wasm-embed.mjs');
    const engine = fs.readFileSync(enginePath);
    const wasm = fs.readFileSync(wasmPath);
    const patchedEngine = embedWasm(engine, wasm);
    assert.ok(patchedEngine.length > engine.length, 'embedded engine grew (\\xHH encoding)');
    const extracted = extractEmbeddedWasm(patchedEngine);
    assert.strictEqual(extracted.length, wasm.length);
    assert.ok(Buffer.compare(extracted, wasm) === 0, 'extracted wasm is byte-identical to the patched one');
});
