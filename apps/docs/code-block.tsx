import type { ComponentProps } from "react";
import { Recess } from "./recess";

export function CodeBlock({ className = "", ...props }: ComponentProps<"pre">) {
  return (
    <pre
      {...props}
      className={`code-block ${className}`}
    />
  );
}

export function RecessedCode(props: ComponentProps<"pre">) {
  return (
    <Recess className="code-recess">
      <CodeBlock {...props} />
    </Recess>
  );
}
