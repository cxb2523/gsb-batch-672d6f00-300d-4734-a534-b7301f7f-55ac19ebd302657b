"use client";

import { FolderIcon, HouseIcon, StarIcon } from "@phosphor-icons/react";
import { SideNav, SideNavItem } from "@/components/ui/oyn/side-nav";

export default function SideNavWithLoadingState() {
  return (
    <SideNav
      aria-label="Workspace with loading"
      defaultHref="#overview"
      onNavigate={() =>
        new Promise<void>((resolve) => setTimeout(resolve, 2400))
      }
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
