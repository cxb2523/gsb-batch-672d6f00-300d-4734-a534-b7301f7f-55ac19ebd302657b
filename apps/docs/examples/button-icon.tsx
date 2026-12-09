"use client";

import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/oyn/button";

export default function ButtonIcon() {
  return (
    <Button size="icon" variant="secondary" aria-label="Search">
      <MagnifyingGlassIcon />
    </Button>
  );
}
