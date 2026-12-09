"use client";

import {
  ClipboardIcon,
  CopyIcon,
  ScissorsIcon,
} from "@phosphor-icons/react";
import { Button } from "@/components/ui/oyn/button";
import { ButtonGroup } from "@/components/ui/oyn/button-group";

export default function ClipboardActions() {
  return (
    <ButtonGroup aria-label="Clipboard actions" slideToPress>
      <Button variant="secondary">
        <ScissorsIcon />
        Cut
      </Button>
      <Button variant="secondary">
        <CopyIcon />
        Copy
      </Button>
      <Button variant="secondary">
        <ClipboardIcon />
        Paste
      </Button>
    </ButtonGroup>
  );
}
