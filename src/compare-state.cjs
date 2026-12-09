// Pure per-side visibility state for the comparison view.
//
// The shipped gds-lens 1.8.0 viewer folds the two layouts' layers into one row
// per (layer, datatype) and drives the engine with a tag-only visibility call,
// so a shared row's single checkbox hides BOTH sides and the panel has no way
// to say which layout a row belongs to when both have it. The patched viewer
// (vendor/gds-lens/src/viewer.js) keeps an explicit { a, b } visibility per
// folded tag; this module is the framework-free core of that model so the rules
// are unit-testable in this repository's `npm test` without a browser.
//
// The matching engine patch (vendor/gds-lens/gds-lens-engine.inline.patched.wasm,
// applied to func set_layer_visible) reads a source filter out of the high
// bits of the datatype argument:
//   datatypeArg = (realDatatype & 0xffff) | (filter << 16)
//   filter 0 = every LayerBuffer with the tag (the original behaviour)
//   filter 1 = slot A (engine source 0)
//   filter 2 = slot B (engine source 1)
// The embind binding converts only the third (bool) argument, so the integer
// datatype channel survives unchanged.

'use strict';

const FILTER_ALL = 0;
const FILTER_A = 1;
const FILTER_B = 2;
const DATATYPE_MASK = 0xffff;
const FILTER_SHIFT = 16;
const FILTER_MASK = 3;

function encodeDatatype(datatype, filter) {
    return (Number(datatype) & DATATYPE_MASK) |
           ((Number(filter) & FILTER_MASK) << FILTER_SHIFT);
}

function decodeDatatype(datatypeArg) {
    return Number(datatypeArg) & DATATYPE_MASK;
}

function decodeFilter(datatypeArg) {
    return (Number(datatypeArg) >>> FILTER_SHIFT) & FILTER_MASK;
}

function filterForSlot(slotId) {
    return slotId === 'b' ? FILTER_B : FILTER_A;
}

function slotForFilter(filter) {
    return filter === FILTER_B ? 'b' : 'a';
}

// Creates the per-tag model. Keys are the same `${layer}/${datatype}` tags the
// layer rows use. Values are plain `{ a: boolean, b: boolean }`; for a
// single-side row the absent side is simply never consulted (the row's
// `sources` list says which sides exist).
function createCompareVisibilityModel() {
    const state = new Map();

    return {
        has(tag) {
            return state.has(tag);
        },
        get(tag) {
            return state.get(tag) || null;
        },
        // Seeds a tag the first time the panel builds it. `sources` is the
        // folded row's source list (`['a']`, `['b']` or `['a','b']`);
        // `engineVisibleBySource` is the raw getLayers() array indexed by
        // engine source (0 = A, 1 = B). Existing user choices survive a
        // re-render (Load/Unload .lyp and reload both rebuild the list).
        seed(tag, sources, engineVisibleBySource) {
            const existing = state.get(tag);
            if (existing) return existing;
            const entry = { a: true, b: true };
            for (const side of ['a', 'b']) {
                if (Array.isArray(sources) && sources.includes(side)) {
                    const sourceIndex = side === 'a' ? 0 : 1;
                    const visible = engineVisibleBySource ? engineVisibleBySource[sourceIndex] : undefined;
                    entry[side] = visible === undefined ? true : !!visible;
                }
            }
            state.set(tag, entry);
            return entry;
        },
        setSide(tag, side, visible) {
            const entry = state.get(tag) || { a: true, b: true };
            entry[side] = !!visible;
            state.set(tag, entry);
            return entry;
        },
        // Bulk All/None/Invert and the category checkbox act on every side.
        setBoth(tag, visible) {
            const entry = state.get(tag) || { a: true, b: true };
            entry.a = !!visible;
            entry.b = !!visible;
            state.set(tag, entry);
            return entry;
        },
        // Solo snapshots the whole model so clicking S again restores the
        // previous per-side choices, not just a single combined checkbox.
        snapshot() {
            return new Map([...state].map(([tag, entry]) => [tag, { a: entry.a, b: entry.b }]));
        },
        restore(snapshot) {
            state.clear();
            for (const [tag, entry] of snapshot) {
                state.set(tag, { a: !!entry.a, b: !!entry.b });
            }
        },
        tags() {
            return [...state.keys()];
        },
        size() {
            return state.size;
        }
    };
}

// Plans the engine calls that reconcile one folded row with its model entry.
// When both present sides want the same value, one unfiltered call is enough
// (and also updates the engine's tag-level descriptor). In a split state the
// two sides need separate source-filtered calls so only the intended
// LayerBuffer -- and therefore only that side's draw and difference mask --
// changes.
function planRowCalls(layer, datatype, sources, entry) {
    const present = (Array.isArray(sources) ? sources : []).filter((side) => side === 'a' || side === 'b');
    if (!entry) return [];
    if (present.length === 2 && entry.a === entry.b) {
        return [{
            slot: null,
            filter: FILTER_ALL,
            datatypeArg: encodeDatatype(datatype, FILTER_ALL),
            visible: !!entry.a
        }];
    }
    return present.map((slot) => ({
        slot,
        filter: filterForSlot(slot),
        datatypeArg: encodeDatatype(datatype, filterForSlot(slot)),
        visible: !!entry[slot]
    }));
}

module.exports = {
    FILTER_ALL,
    FILTER_A,
    FILTER_B,
    DATATYPE_MASK,
    FILTER_SHIFT,
    encodeDatatype,
    decodeDatatype,
    decodeFilter,
    filterForSlot,
    slotForFilter,
    createCompareVisibilityModel,
    planRowCalls
};
