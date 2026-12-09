/**
 * Shared ray / axis-aligned-box intersection math.
 *
 * This is the single canonical slab test used by both the direct per-splat
 * oracle (`SplatRaycaster.intersectRay`) and the BVH traversal
 * (`CpuSplatBVH`). Keeping one implementation guarantees that an index query
 * and a brute-force scan evaluate the exact same arithmetic and therefore
 * agree on hit index and distance.
 *
 * The semantics intentionally match the historical `SplatRaycaster.intersectBox`
 * contract:
 *  - parallel slab with the origin outside the slab -> no intersection;
 *  - overlapping slab intervals with `tmax < tmin` -> no intersection;
 *  - otherwise return the entry distance `tmin` when it is non-negative,
 *    else the exit distance `tmax` (ray origin inside the box).
 */
export interface RayLike {
  origin: ArrayLike<number>;
  direction: ArrayLike<number>;
}

export function rayBoxEntryDistance(
  ray: RayLike,
  boxMin: ArrayLike<number>,
  boxMax: ArrayLike<number>,
  offset: number = 0
): number | null {
  let tmin = -Infinity;
  let tmax = Infinity;

  for (let i = 0; i < 3; i++) {
    const dir = ray.direction[i];
    if (Math.abs(dir) < 1e-8) {
      // Ray is parallel to the slab; if origin is outside slab bounds, no hit.
      if (ray.origin[i] < boxMin[offset + i] || ray.origin[i] > boxMax[offset + i]) {
        return null;
      }
      continue;
    }

    const invD = 1.0 / dir;
    let t0 = (boxMin[offset + i] - ray.origin[i]) * invD;
    let t1 = (boxMax[offset + i] - ray.origin[i]) * invD;

    if (invD < 0.0) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }

    tmin = Math.max(tmin, t0);
    tmax = Math.min(tmax, t1);

    if (tmax < tmin) {
      return null;
    }
  }

  return tmin >= 0 ? tmin : tmax >= 0 ? tmax : null;
}
