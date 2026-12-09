"use client";

import { PlusIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/oyn/button";

export default function ButtonIconRounded() {
  return (
    <Button size="icon" style={{ borderRadius: 999 }} aria-label="Add">
      <PlusIcon />
    </Button>
  );
}
