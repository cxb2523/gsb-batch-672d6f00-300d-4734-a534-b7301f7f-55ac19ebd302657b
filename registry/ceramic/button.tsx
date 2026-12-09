"use client";

import "./colors.css";
import "./button.css";
import {
  useContext,
  useMemo,
  type Ref,
  type ComponentProps,
} from "react";
import { ButtonGroupContext, type TextSize } from "./button-group-context";
import { Button as Action } from "@ui-sdk/react/button";
import { useCeramicControl } from "./ceramic-control";

import { useButtonPreset, type ButtonVariant } from "./use-button-preset";

export * from "@ui-sdk/react/button";

export function useButtonSurface(
  variant: ButtonVariant,
  ref?: Ref<HTMLElement>,
  {
    loading = false,
    interactionTarget,
  }: {
    loading?: boolean;
    interactionTarget?: (host: HTMLElement) => HTMLElement;
  } = {},
) {
  const preset = useButtonPreset(variant);
  const surface = useMemo(() => ({
    ...preset.surface,
    wallLight: loading,
  }), [preset.surface, loading]);
  return useCeramicControl({
    restHeight: loading ? -5 : preset.restHeight,
    hoverHeight: preset.hoverHeight,
    pressedHeight: preset.pressedHeight,
    interactionTarget,
    duration: preset.duration,
    pressDuration: preset.pressDuration,
    surface,
  }, ref);
}

export function Button({
  variant = "secondary",
  size,
  ...props
}: ComponentProps<typeof Action> & {
  variant?: ButtonVariant;
  size?: TextSize | "icon" | "icon-xs" | "icon-sm" | "icon-lg";
}) {
  const group = useContext(ButtonGroupContext);
  const face = useButtonSurface(variant, props.ref);
  // A trigger rendering a Button has already bound its material to this host.
  return (
    <Action
      {...props}
      disabled={group.disabled || props.disabled}
      {...("data-oyn-face" in props
        ? undefined
        : {
            ...face,
            "data-oyn-button": variant,
            "data-oyn-size": size ?? group.size ?? "default",
          })}
    />
  );
}
