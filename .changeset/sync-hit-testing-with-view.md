---
"react-vello": patch
---

Keep pointer hit-testing and interaction state in sync with what is on screen.

Hit regions were built in presentation-space coordinates, but pointer events
were read off the element's current display box and used directly. Any CSS
scale on an ancestor, or a size change that landed before the next frame drew,
left the pointer mapping to a stale position — you clicked where a shape used
to be. Pointer coordinates are now normalised against the presentation size,
resolved from the live `Canvas` props so a commit's new size is honoured even
before the redraw.

`visible={false}` and `listening={false}` are now enforced at dispatch time,
not just when regions are rebuilt, so a node toggled hidden or muted between
frames no longer receives a click meant for what is beneath it, and a hidden
group takes its whole subtree out of the hit test.

`unmount()` now tears the container down completely: pointer listeners are
removed, the ResizeObserver is disconnected, the pending frame is cancelled, the
WASM driver is disposed, and hover/capture/drag state is cleared off the nodes.
Mounting a second root on the same canvas detaches the previous owner first,
so a remounted canvas starts clean instead of inheriting ghost hovers or a wedged
drag.

Drag and hover state is also reconciled on every commit: a drag whose node
disappeared is ended, a hover path that pointed at a now-hidden node is
compacted, and a `pointerup`/`pointercancel` outside every shape still ends the
gesture it started. Long-running interactions no longer accumulate stale
sessions or captures.
