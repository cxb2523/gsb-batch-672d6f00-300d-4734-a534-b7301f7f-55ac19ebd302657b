import type {
  MaterialInstance,
  SurfaceBindingContext,
  SurfaceBinding,
} from "@oyn/core";
import type { Point } from "@oyn/core";
/** Ceramic policy, not a Surface input default. Positions are viewport CSS pixels. */
export type CeramicLight = Readonly<{
  source?: "pointer" | "fixed";
  position?: Point;
  onLeave?: "hold" | "return";
  onBlur?: "hold" | "return";
  onHidden?: "hold" | "return";
}>;
/** Explicit public defaults; omission and explicit undefined have the same meaning. */
export const ceramicLightDefaults = Object.freeze({
  source: "pointer",
  position: Object.freeze({ x: 100, y: 100 }),
  onLeave: "hold",
  onBlur: "hold",
  onHidden: "hold",
} satisfies Required<CeramicLight>);
export function validateLight(light: CeramicLight = {}) {
  if (
    light.source !== undefined &&
    !["pointer", "fixed"].includes(light.source)
  )
    throw Error("Invalid Ceramic light source.");
  for (const policy of [light.onLeave, light.onBlur, light.onHidden])
    if (policy !== undefined && policy !== "hold" && policy !== "return")
      throw Error("Invalid Ceramic light policy.");
  if (
    light.position &&
    ![light.position.x, light.position.y].every(
      (v) => Number.isFinite(v) && Number.isFinite(Math.fround(v)),
    )
  )
    throw Error("Invalid Ceramic light position.");
}
export type CeramicJoins = { start: boolean; end: boolean; vertical: boolean };
export function ceramicBinding(
  light: CeramicLight = {},
  receiver = false,
  joins: CeramicJoins = { start: false, end: false, vertical: false },
): NonNullable<MaterialInstance["bind"]> {
  validateLight(light);
  // Own the policy snapshot; never mutate or depend on a caller's mutable object.
  const config = {
    source: light.source ?? ceramicLightDefaults.source,
    position: { ...(light.position ?? ceramicLightDefaults.position) },
    onLeave: light.onLeave ?? ceramicLightDefaults.onLeave,
    onBlur: light.onBlur ?? ceramicLightDefaults.onBlur,
    onHidden: light.onHidden ?? ceramicLightDefaults.onHidden,
  };
  return (context: SurfaceBindingContext): SurfaceBinding => {
    let radius = 0;
    const receiverLit = () => {
      const p = context.inputs.pointer.getSnapshot();
      return !!(
        p.inside &&
        p.focused &&
        p.visible &&
        context.element.matches(":hover")
      );
    };
    let lastLit = false;
    if (config.source !== "fixed" || receiver) {
      const unsubscribe = context.inputs.pointer.subscribe(
        config.source !== "fixed"
          ? context.requestDraw
          : () => {
              if (receiverLit() || lastLit) context.requestDraw();
            },
      );
      context.signal.addEventListener("abort", unsubscribe, { once: true });
    }
    return {
      measure() {
        const style = getComputedStyle(context.element);
        const start =
          style.getPropertyValue("--oyn-ceramic-join-start").trim() === "1";
        const end =
          style.getPropertyValue("--oyn-ceramic-join-end").trim() === "1";
        joins.vertical =
          style.getPropertyValue("--oyn-ceramic-join-axis").trim() === "y";
        const reverse = !joins.vertical && style.direction === "rtl";
        joins.start = reverse ? end : start;
        joins.end = reverse ? start : end;
        radius =
          parseFloat(
            joins.start
              ? style.borderBottomRightRadius
              : style.borderTopLeftRadius,
          ) || 0;
      },
      frame(frame) {
        const pointer = context.inputs.pointer.getSnapshot();
        const returning =
          (!pointer.inside && config.onLeave === "return") ||
          (!pointer.focused && config.onBlur === "return") ||
          (!pointer.visible && config.onHidden === "return");
        const point =
          config.source === "fixed" || returning
            ? config.position
            : (pointer.position ?? config.position);
        const local = frame.toLocal(point);
        if (!receiver) return [local.x, local.y, radius];
        lastLit = receiverLit() && !!pointer.position;
        // Main-light hold/fixed policy does not pin the virtual lamp under the card.
        const lamp =
          lastLit && pointer.position && point !== pointer.position
            ? frame.toLocal(pointer.position)
            : local;
        if (joins.start || joins.end)
          return [
            local.x,
            local.y,
            radius,
            Number(lastLit),
            lamp.x,
            lamp.y,
            Number(joins.start) * (joins.vertical ? -1 : 1),
            Number(joins.end) * (joins.vertical ? -1 : 1),
          ];
        return lastLit
          ? [local.x, local.y, radius, 1, lamp.x, lamp.y]
          : [local.x, local.y, radius, 0];
      },
    };
  };
}
