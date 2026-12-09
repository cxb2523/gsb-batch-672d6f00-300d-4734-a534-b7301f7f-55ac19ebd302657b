import { SHADOW } from "./optics.js";
import defaults from "./defaults.json" with { type: "json" };
export function validateElevation(value: number) {
  if (!Number.isFinite(Math.fround(value)) || value < 0)
    throw Error("Ceramic maximum elevation must be finite and nonnegative.");
}
/** Bound each shadow contribution to 0.0005 alpha, plus two CSS px for AA. */
export function shadowBounds(
  width: number,
  height: number,
  elevation: number,
  shadow: ArrayLike<number> = [
    defaults.shadowLightHeight,
    defaults.shadowLightSize,
    defaults.shadowStrength,
    defaults.contactShadowStrength,
  ],
  distanceLimit = defaults.shadowDistanceLimit,
) {
  const [lightHeight, lightSize, strength, contact] = Array.from(shadow);
  validateElevation(elevation);
  if (!elevation) return { x: 2, y: 2 };
  // A reservation covers every animated height up to elevation.
  const ratio = lightHeight > 0 ? elevation / Math.max(elevation, lightHeight - elevation) : 0;
  const epsilon = 0.0005;
  const tail =
    Math.max(lightSize * ratio * 0.5, SHADOW.minSigma) *
    Math.sqrt(2 * Math.max(0, Math.log(Math.max(1, strength / epsilon))));
  // min(height, 1) conservatively bounds relief coverage. Do not attenuate by
  // global cast strength: the shader's local projected coverage may be zero.
  const aoStrength = contact * Math.min(elevation, 1);
  const ao =
    Math.max(0.0001, elevation * SHADOW.aoFalloff) *
    Math.max(0, Math.log(Math.max(1, aoStrength / epsilon)));
  const extent = (size: number) =>
    Math.ceil(
      Math.max(
        strength > epsilon ? (distanceLimit + size / 2) * ratio + tail : 0,
        ao,
      ) + 2,
    );
  return { x: extent(width), y: extent(height) };
}

/** A single reservation for everything the material writes onto the receiver. */
export function receiverBounds(
  w: number,
  h: number,
  height: number,
  shadow: ArrayLike<number>,
  frostReachPerHeight: number,
  distanceLimit: number,
) {
  const pad = shadowBounds(w, h, height, shadow, distanceLimit);
  const reach = Math.ceil(height * frostReachPerHeight);
  return { x: Math.max(pad.x, reach), y: Math.max(pad.y, reach) };
}
