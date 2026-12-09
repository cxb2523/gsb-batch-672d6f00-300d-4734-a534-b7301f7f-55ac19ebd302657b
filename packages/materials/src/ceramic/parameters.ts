import type { CeramicLight } from "./interaction.js";
import { validateElevation } from "./bounds.js";
import defaults from "./defaults.json" with { type: "json" };

export type CeramicOptions = {
  /**
   * Analytic relief: positive raised, negative recessed, zero flat.
   */
  elevation?: number;
  /** Fraction toward white or black per pixel of signed elevation, in [0, 1]. */
  elevationBrightness?: number;
  /** Enable a white light along the lower wall of a recessed surface. */
  wallLight?: boolean;
  /** Horizontal distance from the opening to the flat floor, in CSS pixels. */
  insetWallWidth?: number;
  /**
   * Projected-shadow light height above the ground. At or below the face only contact shadow remains.
   */
  shadowLightHeight?: number;
  /**
   * Area-light size controlling shadow blur.
   */
  shadowLightSize?: number;
  /**
   * Cast-shadow opacity, in [0,1].
   */
  shadowStrength?: number;
  /**
   * Contact-shadow opacity, in [0,1].
   */
  contactShadowStrength?: number;
  /**
   * Edge width.
   */
  rim?: number;
  /** Directional shading of the raised crown, from 0 (off) to 4. */
  raisedDirectionalShading?: number;
  /** Directional shading of the recessed walls, from 0 (off) to 4. */
  recessedDirectionalShading?: number;
  /**
   * Surface-reflection light height, separate from shadow projection.
   */
  lightZ?: number;
  /** Brightness of the fixed horizon reflected in the glaze. Defaults to 1. */
  roomLightStrength?: number;
  /**
   * White ground glow strength in a dark color scheme.
   */
  darkFrost?: number;
  /** Outer glow reach in CSS pixels per pixel of positive elevation. */
  frostSpread?: number;
  /** Effective emitter radii and side lamp height, all in CSS pixels. */
  coreRadius?: number;
  mainDiffuserRadius?: number;
  sideDiffuserRadius?: number;
  sideLightHeight?: number;
  /** Peak brightness of the face reflection. Values above 1 can exceed white in HDR. */
  pointerGlowStrength?: number;
  /** Key light core and halo brightness on hover, from 0 to 1. Defaults to 1. Fully transparent surfaces suppress the core and halo at every pointer position. */
  hoverKeyLightScale?: number;
  /** Soft limit on horizontal light offset before shadow projection, in CSS pixels. */
  shadowDistanceLimit?: number;
  /** Pointer/fixed light-source policy, independent of environment and lighting. */
  light?: CeramicLight;
  /**
   * Maximum raised elevation reserved for canvas padding; not a clamp or target.
   * Omission reserves initial elevation. Cannot shrink below initial height.
   */
  maxElevation?: number;
};

// Own caller-provided nested light policy at every public configuration boundary.
export function snapshotCeramicOptions<T extends CeramicOptions>(
  options: T,
): T {
  return {
    ...options,
    light: options.light
      ? {
          ...options.light,
          position: options.light.position
            ? { ...options.light.position }
            : undefined,
        }
      : undefined,
  };
}

export function resolveCeramicParameters(options: CeramicOptions = {}) {
  const settings = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    const value = options[key];
    if (value !== undefined) settings[key] = value;
  }
  for (const [name, value] of Object.entries(settings)) {
    if (
      !Number.isFinite(value) ||
      !Number.isFinite(Math.fround(value)) ||
      (value < 0 && name !== "elevation")
    )
      throw Error(`Invalid Ceramic ${name}.`);
  }
  for (const key of [
    "elevationBrightness",
    "shadowStrength",
    "contactShadowStrength",
    "hoverKeyLightScale",
  ] as const) {
    if (settings[key] > 1) throw Error(`Ceramic ${key} must be in [0, 1].`);
  }
  for (const key of ["raisedDirectionalShading", "recessedDirectionalShading"] as const) {
    if (settings[key] > 4) throw Error(`Ceramic ${key} must be in [0, 4].`);
  }
  const lightHeight = Math.fround(settings.shadowLightHeight);
  const validateSignedElevation = (value: number) => {
    if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value)))
      throw Error("Ceramic elevation must be a finite f32.");
  };
  validateSignedElevation(settings.elevation);
  const elevation = settings.elevation;
  if (options.maxElevation !== undefined)
    validateElevation(options.maxElevation);
  if (options.wallLight !== undefined && typeof options.wallLight !== "boolean")
    throw Error("Ceramic wallLight must be a boolean.");
  const values = [
    0,
    elevation,
    settings.rim,
    settings.raisedDirectionalShading,
    0, 0, 0, 0,
    settings.shadowDistanceLimit,
    settings.recessedDirectionalShading,
    settings.frostSpread,
    settings.elevationBrightness,
    lightHeight,
    settings.shadowLightSize,
    settings.shadowStrength,
    settings.contactShadowStrength,
    settings.lightZ,
    settings.roomLightStrength,
    0,
    0,
    settings.sideLightHeight, 0, 0,
    settings.pointerGlowStrength,
    settings.sideDiffuserRadius,
    settings.mainDiffuserRadius,
    settings.coreRadius,
    settings.hoverKeyLightScale,
    Number(options.wallLight ?? false), 0, settings.insetWallWidth, 0,
  ];
  return {
    values,
    elevation,
    validateSignedElevation,
    frostReachPerHeight:
      settings.darkFrost > 0 ? settings.frostSpread : 0,
  };
}
