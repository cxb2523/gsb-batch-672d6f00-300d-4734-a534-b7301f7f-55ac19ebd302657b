import { useMemo, type Ref } from "react";
import { mergeProps } from "@ui-sdk/react/primitive";
import {
  type Material,
  type MaterialInstance,
  type SurfaceBindingContext,
} from "@oyn/core";
import { bindMotion } from "@oyn/core";
import { wallLightMotion } from "./control-motion";
import type { CeramicOptions } from "@oyn/materials";
import { createCeramicMaterial, useMaterial } from "@oyn/react";
import { bindAnimatedElevation } from "./animated-elevation";


const unavailable =
  ":disabled,[aria-disabled=true],[data-disabled],[aria-busy=true],[data-pending]";
const actionable =
  "button,a[href],summary,[role=button],[role=switch],[role=tab]";

/** UI owns gestures and animation values; Surface only binds and renders them. */
type ControlOptions = {
  restHeight: number;
  hoverHeight: number;
  pressedHeight: number;
  duration: number;
  pressDuration: number;
  surface: CeramicOptions;
  interactionTarget?: (host: HTMLElement) => HTMLElement;
};

const createControl = ({
  restHeight, hoverHeight, pressedHeight, duration, pressDuration, surface, interactionTarget,
}: ControlOptions): Material<{}> => ({
  create() {
    const source = createCeramicMaterial({
      ...surface,
      elevation: restHeight,
      maxElevation: Math.max(0, restHeight, hoverHeight, pressedHeight),
    });
    // Extend only the binding, preserving the source material's live contract.
    const material: MaterialInstance<{}> = Object.create(source, {
      update: { value: undefined },
      bind: {
        value(context: SurfaceBindingContext) {
          const { motion, binding } = bindAnimatedElevation(
            source,
            context,
            restHeight,
            () => false,
            duration,
          );
          const element =
            interactionTarget?.(context.element) ?? context.element;
          const doc = element.ownerDocument;
          const view = doc.defaultView!;
          const options = { signal: context.signal };
          if (surface?.wallLight) {
            const stop = bindMotion(
              wallLightMotion(view),
              source.setWallLightPosition,
            );
            context.signal.addEventListener("abort", stop, { once: true });
          }
          let hovered =
            view.matchMedia("(hover: hover)").matches &&
            element.matches(":hover");
          let focused = element.matches(":focus-visible");
          let key: string | undefined;
          let pointer: { id: number; inside: boolean } | undefined;
          let wasPressed = false;
          let pressFrame = 0;

          function releasePointer() {
            pointer = undefined;
            doc.removeEventListener("pointerup", endPointer, true);
            doc.removeEventListener("pointercancel", endPointer, true);
          }
          function update() {
            const disabled =
              element.matches(unavailable) || !!element.closest("[inert]");
            if (disabled) {
              releasePointer();
              key = undefined;
              hovered = focused = false;
            }
            const enabled = !disabled && element.matches(actionable);
            const pressed = enabled && (key !== undefined || !!pointer?.inside);
            // A trackpad can send both edges of a tap before the next paint.
            if (pressFrame && enabled && !pressed) return;
            const target = !enabled
              ? restHeight
              : pressed
                ? pressedHeight
                : hovered || focused
                  ? hoverHeight
                  : restHeight;
            motion.setTarget(
              target,
              pressed || wasPressed ? pressDuration : duration,
            );
            if (pressed && !wasPressed && !pressFrame) {
              pressFrame = view.requestAnimationFrame(function finishPress() {
                if (motion.get() !== pressedHeight && wasPressed) {
                  pressFrame = view.requestAnimationFrame(finishPress);
                  return;
                }
                pressFrame = 0;
                update();
              });
            }
            wasPressed = pressed;
          }
          function endPointer(event: PointerEvent) {
            if (event.pointerId !== pointer?.id) return;
            if (event.type === "pointercancel") hovered = false;
            releasePointer();
            update();
          }
          element.addEventListener(
            "pointerenter",
            (event) => {
              hovered = event.pointerType !== "touch";
              if (pointer?.id === event.pointerId) pointer.inside = true;
              update();
            },
            options,
          );
          element.addEventListener(
            "pointerleave",
            () => {
              hovered = false;
              if (pointer) pointer.inside = false;
              update();
            },
            options,
          );
          function beginPointer(event: PointerEvent) {
            if (!event.isPrimary || pointer || !(event.buttons & 1)) return;
            pointer = { id: event.pointerId, inside: true };
            doc.addEventListener("pointerup", endPointer, true);
            doc.addEventListener("pointercancel", endPointer, true);
            update();
          }
          element.addEventListener("pointerdown", beginPointer, options);
          element.addEventListener(
            "gotpointercapture",
            (event) => {
              if (
                event.pointerType === "touch" &&
                element.parentElement?.hasAttribute("data-oyn-slide")
              )
                beginPointer(event);
            },
            options,
          );
          // Pointer capture can suppress enter/leave. It must not extend the
          // material's hit area or leave a key pressed after an outside release.
          element.addEventListener(
            "pointermove",
            (event) => {
              if (pointer?.id !== event.pointerId) return;
              const bounds = element.getBoundingClientRect();
              pointer.inside =
                event.clientX >= bounds.left &&
                event.clientX < bounds.right &&
                event.clientY >= bounds.top &&
                event.clientY < bounds.bottom;
              hovered = event.pointerType !== "touch" && pointer.inside;
              update();
            },
            options,
          );
          element.addEventListener(
            "lostpointercapture",
            () => {
              releasePointer();
              update();
            },
            options,
          );
          element.addEventListener(
            "focus",
            () => {
              focused = element.matches(":focus-visible");
              update();
            },
            options,
          );
          element.addEventListener(
            "blur",
            () => {
              focused = false;
              key = undefined;
              update();
            },
            options,
          );
          element.addEventListener(
            "keydown",
            (event) => {
              if (
                event.target !== element ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey
              )
                return;
              if (
                event.key === "Enter" ||
                (event.key === " " && !element.matches("a[href]"))
              ) {
                key = event.key;
                update();
              }
            },
            options,
          );
          element.addEventListener(
            "keyup",
            (event) => {
              if (event.key !== key) return;
              key = undefined;
              update();
            },
            options,
          );
          view.addEventListener(
            "blur",
            () => {
              releasePointer();
              key = undefined;
              hovered = focused = false;
              update();
            },
            options,
          );
          update();
          context.signal.addEventListener(
            "abort",
            () => {
              releasePointer();
              view.cancelAnimationFrame(pressFrame);
            },
            { once: true },
          );
          return binding;
        },
      },
    });
    return material;
  },
});

export function useCeramicControl(
  { restHeight, hoverHeight, pressedHeight, duration, pressDuration, surface, interactionTarget }: ControlOptions,
  ref: Ref<HTMLElement> | undefined,
) {
  const control = useMemo(
    () => createControl({ restHeight, hoverHeight, pressedHeight, duration, pressDuration, surface, interactionTarget }),
    [restHeight, hoverHeight, pressedHeight, duration, pressDuration, surface, interactionTarget],
  );
  const bind = useMaterial({ material: control });
  return {
    ...useMemo(() => mergeProps({ ref: bind }, { ref }), [bind, ref]),
    "data-oyn-control": "",
    "data-oyn-face": restHeight === 0 ? "outline" : restHeight < 0 ? "well" : "key",
  } as const;
}
