import type { ReactNode } from "react";

export function Article({ children }: { children: ReactNode }) {
  return (
    <main className="docs-article">
      {children}
    </main>
  );
}
