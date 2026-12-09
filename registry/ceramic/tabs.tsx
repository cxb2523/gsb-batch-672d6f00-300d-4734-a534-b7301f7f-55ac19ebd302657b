"use client";

import "./colors.css";
import "./tabs.css";
import { useHostRef } from "./use-host-ref";

import type { ComponentProps, ComponentPropsWithRef } from "react";
import { useButtonSurface } from "./button";
import { TabsIndicator, TabsList as List, TabsTab as Tab } from "@ui-sdk/react/tabs";
import {
  useSelectionTrack,
  type TrackAppearance,
} from "./use-selection-track";

import { ceramic, useMaterial } from "@oyn/react";

export * from "@ui-sdk/react/tabs";

export function CeramicTabsList({
  radius,
  ref,
  children,
  style,
  ...props
}: ComponentProps<typeof List> & TrackAppearance) {
  const { list, indicator } = useSelectionTrack({
    radius,
    ref,
    style,
  });
  return (
    <List {...props} {...list}>
      {(state) => (
        <>
          <TabsIndicator data-slot="tabs-indicator" {...indicator} />
          {typeof children === "function" ? children(state) : children}
        </>
      )}
    </List>
  );
}

export { CeramicTabsList as TabsList };

function GhostTabFace({ ref, ...props }: ComponentPropsWithRef<"button">) {
  const face = useButtonSurface("ghost", ref);
  const selected = props["aria-selected"];
  if (selected === true || selected === "true") {
    return <button {...props} ref={ref} />;
  }
  return <button {...props} {...face} />;
}

export function TabsTab({ render = <GhostTabFace />, ...props }: ComponentProps<typeof Tab>) {
  return <Tab {...props} render={render} />;
}

/** One raised surface behind the SDK panels, independent of their presence. */
export function TabsPanels({ ref, ...props }: ComponentPropsWithRef<"div">) {
  const surface = useMaterial({ material: ceramic });
  return (
    <div {...props} ref={useHostRef(surface, ref)} data-oyn-tab-panels="" />
  );
}
