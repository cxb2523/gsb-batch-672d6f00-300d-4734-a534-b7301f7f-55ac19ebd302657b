import type { CeramicMaterial } from "@oyn/materials";
import type { SurfaceBindingContext } from "@oyn/core";
import { bindMotion } from "@oyn/core";
import { createControlMotion } from "./control-motion";

/** A bound control has one elevation writer; a relief-only face vanishes at zero. */
export function bindAnimatedElevation(
  source: CeramicMaterial,
  context: SurfaceBindingContext,
  initial: number,
  omitFlat: () => boolean,
  duration?: number,
) {
  const binding = source.bind!(context);
  const motion = createControlMotion(
    context.element.ownerDocument.defaultView!,
    initial,
    duration,
  );
  const disconnect = bindMotion(motion, source.setElevation);
  context.signal.addEventListener(
    "abort",
    () => {
      disconnect();
      motion.dispose();
    },
    { once: true },
  );
  const target = binding.material!;
  return {
    motion,
    binding: {
      ...binding,
      material: Object.create(target, {
        passes: {
          get: () => (omitFlat() && motion.get() === 0 ? [] : target.passes),
        },
      }) as typeof target,
    },
  };
}
