"use client";

import { useMemo, useRef, type ComponentProps, type PointerEvent, type TouchEvent } from "react";
import { mergeProps } from "@ui-sdk/react/primitive";
import { ButtonGroupContext, type GroupDefaults } from "./button-group-context";
import "./button-group.css";

export function ButtonGroup({
  orientation = "horizontal",
  slideToPress = false,
  size,
  disabled,
  ...props
}: ComponentProps<"div"> &
  GroupDefaults & {
    orientation?: "horizontal" | "vertical";
    slideToPress?: boolean;
  }) {
  const defaults = useMemo(() => ({ size, disabled }), [size, disabled]);
  const tracking = useRef<number | null>(null);
  const released = useRef<HTMLButtonElement | null | undefined>(undefined);
  function memberAt(event: PointerEvent<HTMLDivElement>) {
    const group = event.currentTarget;
    const hit = group.ownerDocument.elementFromPoint(
      event.clientX,
      event.clientY,
    );
    const button = hit?.closest<HTMLButtonElement>("button[data-oyn-button]");
    return button?.parentElement === group &&
      !button.matches(":disabled, [aria-disabled=true], [aria-haspopup]")
      ? button
      : null;
  }
  const touch = slideToPress
    ? {
        onPointerDown(event: PointerEvent<HTMLDivElement>) {
          if (event.pointerType !== "touch" || !event.isPrimary) return;
          const member = memberAt(event);
          if (!member) return;
          released.current = undefined;
          tracking.current = event.pointerId;
          member.setPointerCapture(event.pointerId);
        },
        onPointerMove(event: PointerEvent<HTMLDivElement>) {
          if (tracking.current !== event.pointerId) return;
          const target = memberAt(event) ?? event.currentTarget;
          if (!target.hasPointerCapture(event.pointerId))
            target.setPointerCapture(event.pointerId);
        },
        onPointerUp(event: PointerEvent<HTMLDivElement>) {
          if (tracking.current !== event.pointerId) return;
          released.current = memberAt(event);
          tracking.current = null;
        },
        onPointerCancel(event: PointerEvent<HTMLDivElement>) {
          if (tracking.current === event.pointerId) tracking.current = null;
        },
        onTouchEnd(event: TouchEvent<HTMLDivElement>) {
          const member = released.current;
          if (member === undefined) return;
          released.current = undefined;
          // Browsers suppress clicks after a slide. Consume the compatibility
          // click for this gesture and activate its final button exactly once.
          event.preventDefault();
          member?.focus({ preventScroll: true });
          member?.click();
        },
      }
    : {};
  return (
    <ButtonGroupContext.Provider value={defaults}>
      <div
        {...mergeProps(touch, props)}
        data-oyn-slide={slideToPress || undefined}
        role="group"
        aria-disabled={disabled || props["aria-disabled"]}
        data-oyn-button-group={orientation}
      />
    </ButtonGroupContext.Provider>
  );
}
