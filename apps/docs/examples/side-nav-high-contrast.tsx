"use client";

import { useState } from "react";
import { FolderIcon, HouseIcon, StarIcon } from "@phosphor-icons/react";
import { SideNav, SideNavItem } from "@/components/ui/oyn/side-nav";

export default function SideNavHighContrast() {
  const [current, setCurrent] = useState("#overview");
  return (
    <SideNav
      aria-label="High contrast workspace"
      selectionVariant="primary"
      currentHref={current}
      onNavigate={setCurrent}
    >
      <SideNavItem href="#overview" icon={<HouseIcon />}>
        Overview
      </SideNavItem>
      <SideNavItem href="#projects" icon={<FolderIcon />}>
        Projects
      </SideNavItem>
      <SideNavItem href="#favorites" icon={<StarIcon />}>
        Favorites
      </SideNavItem>
    </SideNav>
  );
}
