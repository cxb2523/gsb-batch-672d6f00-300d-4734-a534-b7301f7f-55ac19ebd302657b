import { useContext, useLayoutEffect, useMemo } from "react";
import { createSurface, type SurfaceOptions } from "@oyn/core";
import { OynContext } from "./OynContext.js";

/** Re-sample CSS after an application edits its palette in place. */
export function useRefreshColors() {
  const engine = useContext(OynContext);
  if (!engine) throw new Error("useRefreshColors requires OynProvider");
  return engine.refreshColors;
}

export type MaterialOptions<P> = SurfaceOptions<P>;

/** React forwards host lifetime and committed props to the one Core binding path. */
export function useMaterial<P, T extends HTMLElement = HTMLElement>(options: MaterialOptions<P>) {
  const { material } = options;
  const engine = useContext(OynContext);
  if (!engine) throw new Error("useMaterial requires OynProvider");
  const surface = useMemo(
    () => createSurface<P>(engine, options),
    [material, engine],
  );
  useLayoutEffect(() => surface.update(options.props as Parameters<typeof surface.update>[0]));
  return surface.bind as (element: T | null) => void | (() => void);
}
