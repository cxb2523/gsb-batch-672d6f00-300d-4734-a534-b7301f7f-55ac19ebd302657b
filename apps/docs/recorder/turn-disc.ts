import type { createTransport } from "./sound";
// Pointer offsets are in the bearing's local plane, including in the tilted view.
export function bindDisc(bearing: HTMLElement, slider: HTMLInputElement, transport: ReturnType<typeof createTransport>) {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  let pointer: number | null = null, previous: number | null = null;
  function point(event: PointerEvent) {
    const radius = bearing.clientWidth / 2;
    const x = event.offsetX - radius, y = event.offsetY - bearing.clientHeight / 2;
    const r = Math.hypot(x, y);
    return { inside: r <= radius, angle: r < 1 ? null : Math.atan2(y, x) * 180 / Math.PI };
  }
  function end(event: Pick<PointerEvent, "pointerId">) {
    if (event.pointerId !== pointer) return;
    pointer = previous = null;
    transport.release();
    bearing.removeAttribute("data-held");
    if (bearing.hasPointerCapture(event.pointerId)) bearing.releasePointerCapture(event.pointerId);
  }
  function turn(event: PointerEvent) {
    if (event.pointerId !== pointer) return;
    const { inside, angle } = point(event);
    if (!inside) { end(event); return; }
    if (angle !== null && previous !== null) {
      const delta = ((angle - previous + 540) % 360) - 180;
      if (delta) transport.turn(delta);
    }
    previous = angle;
  }
  bearing.addEventListener("pointerdown", event => {
    if (slider.disabled || pointer !== null || event.button !== 0 || !event.isPrimary) return;
    const { inside, angle } = point(event);
    if (!inside) return;
    event.preventDefault();
    transport.hold();
    slider.focus({ preventScroll: true });
    pointer = event.pointerId;
    previous = angle;
    bearing.setPointerCapture(pointer);
    bearing.setAttribute("data-held", "");
  }, options);
  bearing.addEventListener("pointermove", turn, options);
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const)
    bearing.addEventListener(type, end, options);
  return () => {
    if (pointer !== null) end({ pointerId: pointer });
    controller.abort();
  };
}
