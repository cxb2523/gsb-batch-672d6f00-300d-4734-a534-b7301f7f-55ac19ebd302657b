"use client";

import { PlusIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/oyn/button";

export default function ButtonWithIcon() {
  return (
    <Button>
      <PlusIcon />
      Add item
    </Button>
  );
}
