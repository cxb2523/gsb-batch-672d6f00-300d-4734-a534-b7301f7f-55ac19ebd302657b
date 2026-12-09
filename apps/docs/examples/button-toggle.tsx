"use client";

import { useState } from "react";
import { Button } from "@/components/ui/oyn/button";

export default function ButtonToggle() {
  const [pinned, setPinned] = useState(false);
  return (
    <Button aria-pressed={pinned} onClick={() => setPinned(!pinned)}>
      Pin
    </Button>
  );
}
