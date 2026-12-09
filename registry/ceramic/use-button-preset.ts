import { useMemo } from "react";
import { ceramicDefaults } from "@oyn/materials";
import preset from "./button-preset";

export type ButtonVariant = keyof typeof preset.variants;

export function useButtonPreset(variant: ButtonVariant) {
  return useMemo(() => {
    const { shadowStrength, ...heights } = {
      shadowStrength: ceramicDefaults.shadowStrength,
      ...preset.variants[variant],
    };
    return {
      ...preset.defaults,
      ...heights,
      surface: { shadowStrength },
    };
  }, [variant]);
}
