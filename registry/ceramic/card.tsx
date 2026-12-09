"use client";

import { createContext, useContext, type ComponentProps } from "react";
import { ceramic, useMaterial, type CeramicOptions } from "@oyn/react";
import { cardPreset } from "./card-preset";
import { useHostRef } from "./use-host-ref";
import "./colors.css";
import "./card.css";

export const CardPresetContext = createContext<CeramicOptions>(cardPreset);

export function Card({ ref, ...props }: ComponentProps<"div">) {
  const preset = useContext(CardPresetContext);
  const surface = useMaterial({ material: ceramic, props: preset });
  return <div {...props} ref={useHostRef(surface, ref)} data-oyn-card="" />;
}
