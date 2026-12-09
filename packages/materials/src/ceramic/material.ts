import { ceramicDefaults } from "./defaults.js";
import { createParameters } from "@oyn/core";
import type {
  Material,
  MaterialInstance,
  MaterialUpdate,
  SurfaceBindingContext,
} from "@oyn/core";
import { ceramicBinding, type CeramicJoins } from "./interaction.js";
import { ceramicWGSL } from "./shaders.js";
import { receiverBounds } from "./bounds.js";
import {
  resolveCeramicParameters,
  snapshotCeramicOptions,
  type CeramicOptions,
} from "./parameters.js";

export type CeramicProps = CeramicOptions;
export type CeramicMaterial = MaterialInstance<CeramicProps> & {
  setElevation(value: number): void;
  setWallLightPosition(value: number): void;
  update(props: Readonly<CeramicProps>): MaterialUpdate;
};

export const ceramic = {
  create: createCeramicMaterial,
} satisfies Material<CeramicProps>;

/** The same instance serves declarative updates and caller-owned numeric sources. */
export function createCeramicMaterial(
  options: CeramicOptions = {},
): CeramicMaterial {
  let config = snapshotCeramicOptions(options);
  let key = JSON.stringify(config);
  const finishKey = ({ elevation, ...finish }: CeramicProps) =>
    JSON.stringify(finish);
  let finish = finishKey(config);
  let elevation = config.elevation;
  const reservation = Math.max(0, elevation ?? ceramicDefaults.elevation);
  let wallLightPosition = 0;
  const targets = new Set<ReturnType<typeof createResolvedMaterial>>();
  const create = (joins?: CeramicJoins) => {
    const resolved = createResolvedMaterial(
      { ...config, elevation },
      reservation,
      joins,
    );
    resolved.parameters.set(29, wallLightPosition);
    return resolved;
  };
  const initial = create();
  let writeElevation = initial.setElevation;
  const bind = () => (context: SurfaceBindingContext) => {
    const joins = { start: false, end: false, vertical: false };
    const target = create(joins);
    const input = target.bind?.(context);
    const frost = config.darkFrost ?? ceramicDefaults.darkFrost;
    let previous: ReturnType<typeof context.readColors> | undefined;
    const syncColors = () => {
      const colors = context.readColors();
      if (colors === previous) return;
      previous = colors;
      colors.rgba.forEach((channel, i) => target.parameters.set(4 + i, channel));
      const dark = colors.scheme === "dark";
      target.parameters.set(18, Number(dark));
      target.parameters.set(19, dark ? frost : 0);
    };
    syncColors();
    targets.add(target);
    context.signal.addEventListener("abort", () => targets.delete(target), { once: true });
    return {
      ...input,
      material: target,
      measure() {
        syncColors();
        input?.measure?.();
      },
    };
  };
  const material: CeramicMaterial = Object.assign(initial, {
    bind: bind(),
    setElevation(value: number) {
      writeElevation(value);
      elevation = value;
      targets.forEach(target => target.setElevation(value));
    },
    setWallLightPosition(value: number) {
      if (!Number.isFinite(value) || Math.abs(value) > 1)
        throw Error("Ceramic wall light position must be in [-1, 1].");
      wallLightPosition = value;
      material.parameters.set(29, value);
      targets.forEach(target => target.parameters.set(29, value));
    },
    update(next: Readonly<CeramicProps>): MaterialUpdate {
      const nextConfig = snapshotCeramicOptions(next);
      const nextKey = JSON.stringify(nextConfig);
      if (key === nextKey) return;
      const nextFinish = finishKey(nextConfig);
      if (finish === nextFinish) {
        material.setElevation(
          nextConfig.elevation ?? ceramicDefaults.elevation,
        );
        config = nextConfig;
        key = nextKey;
        return "draw";
      }
      // Validate the complete configuration before publishing any changed state.
      const resolved = createResolvedMaterial(
        nextConfig,
        reservation,
      );
      config = nextConfig;
      elevation = config.elevation;
      key = nextKey;
      finish = nextFinish;
      writeElevation = resolved.setElevation;
      resolved.parameters.set(29, wallLightPosition);
      material.parameters = resolved.parameters;
      material.measurePadding = resolved.measurePadding;
      material.bind = bind();
      return "layout";
    },
  });
  return material;
}

/** Internal factory shared by imperative and declarative entry points. */
function createResolvedMaterial(
  options: CeramicOptions,
  reservedElevation?: number,
  joins: CeramicJoins = { start: false, end: false, vertical: false },
): MaterialInstance & { setElevation(value: number): void } {
  const {
    values,
    elevation: initialElevation,
    validateSignedElevation,
    frostReachPerHeight,
  } = resolveCeramicParameters(options);
  const paddingElevation = Math.max(
    0,
    reservedElevation ?? initialElevation,
    options.maxElevation ?? 0,
  );
  const parameters = createParameters(values);
  // Bounds and GPU consume the same f32 optical parameters.
  const shadow = parameters.snapshot().slice(12, 16);
  return {
    bind: ceramicBinding(options.light, true, joins),
    shader: ceramicWGSL,
    parameters,
    // The signed surface composites its own shadow, avoiding an empty draw pass
    // below the plane and a pipeline change when crossing it.
    passes: ["surface"],
    measurePadding(width, height) {
      const pad = receiverBounds(
        width,
        height,
        paddingElevation,
        shadow,
        frostReachPerHeight,
        parameters.get(8),
      );
      // Let the compositor meet the two canvas boxes at the same CSS edge.
      if (!joins.start && !joins.end) return pad;
      return joins.vertical
        ? {
            x: pad.x,
            y: joins.start ? 0 : pad.y,
            bottom: joins.end ? 0 : pad.y,
          }
        : {
            x: joins.start ? 0 : pad.x,
            y: pad.y,
            right: joins.end ? 0 : pad.x,
          };
    },
    setElevation(value: number) {
      validateSignedElevation(value);
      parameters.set(1, value);
    },
  };
}
