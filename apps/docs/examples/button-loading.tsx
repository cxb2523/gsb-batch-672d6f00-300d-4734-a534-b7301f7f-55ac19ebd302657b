"use client";

import { FloppyDiskIcon, HourglassIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/oyn/button";

export default function ButtonLoading() {
  return (
    <Button
      onClick={() => new Promise<void>((resolve) => setTimeout(resolve, 1500))}
      pendingAnnouncement="Saving"
    >
      {({ pending }) => {
        const Icon = pending ? HourglassIcon : FloppyDiskIcon;
        return (
          <>
            <Icon />
            Save
          </>
        );
      }}
    </Button>
  );
}
