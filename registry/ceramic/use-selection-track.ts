import { useHostRef } from "./use-host-ref";
import type { CSSProperties, Ref } from "react";
import { ceramic, useMaterial } from "@oyn/react";

export type TrackAppearance = {
  radius?: number;
};

export function useSelectionTrack<State>({
  radius,
  ref,
  style,
}: TrackAppearance & {
  ref?: Ref<HTMLDivElement>;
  style?: CSSProperties | ((state: State) => CSSProperties | undefined);
}) {
  const track = useMaterial({ material: ceramic, props: { elevation: -6 } });
  const thumb = useMaterial({ material: ceramic });
  return {
    list: {
      ref: useHostRef(track, ref),
      "data-oyn-track": "",
      style: (state: State): CSSProperties =>
        ({
          "--oyn-track-radius":
            radius === undefined ? undefined : radius + "px",
          ...(typeof style === "function" ? style(state) : style),
        }) as CSSProperties,
    },
    indicator: {
      ref: thumb,
      "data-oyn-indicator": "",
      "aria-hidden": true,
    } as const,
  };
}
