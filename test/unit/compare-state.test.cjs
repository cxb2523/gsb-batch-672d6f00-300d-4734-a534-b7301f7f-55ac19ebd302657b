// Unit tests for the compare view's per-side visibility state machine
// (src/compare-state.cjs), which the patched webview viewer bundles and drives.
const test = require('node:test');
const assert = require('node:assert');
const cs = require('../../src/compare-state.cjs');

test('datatype filter encoding round-trips the real datatype and filter', () => {
    assert.strictEqual(cs.encodeDatatype(0, cs.FILTER_ALL), 0);
    assert.strictEqual(cs.encodeDatatype(0, cs.FILTER_A), 1 << 16);
    assert.strictEqual(cs.encodeDatatype(0, cs.FILTER_B), 2 << 16);
    // A real datatype like 5 survives alongside the filter.
    const arg = cs.encodeDatatype(5, cs.FILTER_A);
    assert.strictEqual(cs.decodeDatatype(arg), 5);
    assert.strictEqual(cs.decodeFilter(arg), cs.FILTER_A);
    assert.strictEqual(cs.decodeFilter(cs.encodeDatatype(0, cs.FILTER_B)), cs.FILTER_B);
    // Values stay positive 32-bit ints for the embind integer argument.
    assert.ok(cs.encodeDatatype(65535, cs.FILTER_B) < 0x80000000);
});

test('filter/slot mapping is A=source0 and B=source1', () => {
    assert.strictEqual(cs.filterForSlot('a'), cs.FILTER_A);
    assert.strictEqual(cs.filterForSlot('b'), cs.FILTER_B);
    assert.strictEqual(cs.slotForFilter(cs.FILTER_A), 'a');
    assert.strictEqual(cs.slotForFilter(cs.FILTER_B), 'b');
    assert.strictEqual(cs.slotForFilter(cs.FILTER_ALL), 'a');
});

test('model seeds shared rows from engine per-source visibility and keeps choices', () => {
    const model = cs.createCompareVisibilityModel();
    // Raw getLayers() order: source 0 = A entry, source 1 = B entry.
    const engineVisible = { 0: true, 1: false };
    const seeded = model.seed('2/0', ['a', 'b'], engineVisible);
    assert.deepStrictEqual(seeded, { a: true, b: false });
    // A re-render (LYP load) must not reset the user's choices.
    model.setSide('2/0', 'a', false);
    const again = model.seed('2/0', ['a', 'b'], { 0: true, 1: true });
    assert.deepStrictEqual(again, { a: false, b: false });
    // Single-side rows seed only their side.
    assert.deepStrictEqual(model.seed('3/0', ['a'], { 0: false }), { a: false, b: true });
    assert.deepStrictEqual(model.seed('4/0', ['b'], { 1: false }), { a: true, b: false });
    // Missing engine flags default to visible.
    assert.deepStrictEqual(model.seed('9/0', ['a', 'b'], null), { a: true, b: true });
});

test('setSide/setBoth and solo snapshot restore per-side state', () => {
    const model = cs.createCompareVisibilityModel();
    model.seed('1/0', ['a', 'b'], null);
    model.setSide('1/0', 'a', false);
    model.setSide('1/0', 'b', false);
    const snap = model.snapshot();
    // Solo a different row, then restore the snapshot.
    model.seed('2/0', ['a', 'b'], null);
    model.setBoth('1/0', true);
    assert.deepStrictEqual(model.get('1/0'), { a: true, b: true });
    model.restore(snap);
    assert.deepStrictEqual(model.get('1/0'), { a: false, b: false });
    assert.strictEqual(model.has('2/0'), false);
});

test('planRowCalls uses one unfiltered call when both sides agree', () => {
    const calls = cs.planRowCalls(2, 0, ['a', 'b'], { a: true, b: true });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].filter, cs.FILTER_ALL);
    assert.strictEqual(calls[0].datatypeArg, 0);
    assert.strictEqual(calls[0].visible, true);

    const off = cs.planRowCalls(2, 0, ['a', 'b'], { a: false, b: false });
    assert.deepStrictEqual(off[0], { slot: null, filter: 0, datatypeArg: 0, visible: false });
});

test('planRowCalls splits shared rows into source-filtered calls', () => {
    const calls = cs.planRowCalls(2, 0, ['a', 'b'], { a: false, b: true });
    assert.deepStrictEqual(calls, [
        { slot: 'a', filter: 1, datatypeArg: 1 << 16, visible: false },
        { slot: 'b', filter: 2, datatypeArg: 2 << 16, visible: true }
    ]);
});

test('planRowCalls handles single-side rows with their own filter', () => {
    const onlyA = cs.planRowCalls(3, 0, ['a'], { a: false, b: true });
    assert.deepStrictEqual(onlyA, [
        { slot: 'a', filter: 1, datatypeArg: 1 << 16, visible: false }
    ]);
    const onlyB = cs.planRowCalls(4, 0, ['b'], { a: true, b: false });
    assert.deepStrictEqual(onlyB, [
        { slot: 'b', filter: 2, datatypeArg: 2 << 16, visible: false }
    ]);
});
