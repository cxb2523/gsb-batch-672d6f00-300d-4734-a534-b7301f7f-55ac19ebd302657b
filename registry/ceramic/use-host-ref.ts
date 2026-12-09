import { useCallback, type Ref } from "react";

// Compose target-local binding cleanup with React 19's forwarded ref cleanup.
export function useHostRef<T extends HTMLElement>(
  bind: (node: T | null) => void | (() => void),
  ref?: Ref<T>,
) {
  return useCallback(
    (node: T | null) => {
      if (!node) return;
      const detach = bind(node);
      const cleanup = typeof ref === "function" ? ref(node) : undefined;
      if (ref && typeof ref !== "function") ref.current = node;
      return () => {
        detach?.();
        if (cleanup) cleanup();
        else if (typeof ref === "function") ref(null);
        else if (ref) ref.current = null;
      };
    },
    [bind, ref],
  );
}
