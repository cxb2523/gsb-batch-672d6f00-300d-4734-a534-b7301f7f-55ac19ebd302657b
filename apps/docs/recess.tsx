"use client";
import type { ReactNode } from "react";
import { ceramic, useMaterial } from "@oyn/react";

export function Recess({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  const ref = useMaterial({ material: ceramic, props: { elevation: -3 } });
  return (
    <div
      ref={ref}
      className={className}
      data-oyn-recess=""
    >
      {children}
    </div>
  );
}
