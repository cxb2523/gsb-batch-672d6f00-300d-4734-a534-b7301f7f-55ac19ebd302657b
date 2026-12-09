import { rayBoxEntryDistance } from '../core/rayMath';
import type { CpuSplatBVH } from '../core/CpuSplatBVH';

export interface Ray {
  origin: Float32Array;    // vec3 [x, y, z]
  direction: Float32Array; // vec3 [x, y, z]
}

export interface RaycastHit {
  splatIndex: number;
  distance: number;
  position: Float32Array;
  /** Scene generation the hit was resolved against, when known. */
  generation?: number;
}

export class SplatRaycaster {
  private cpuIndex: CpuSplatBVH | null = null;

  /**
   * @param device      Optional GPU device (reserved for a GPU traversal path).
   * @param bvhBuffer   Optional BVH buffer reference. When supplied directly by
   *                    a caller the historical `destroy()` contract releases it;
   *                    the BVHBuilder never passes its owned index buffer here.
   */
  constructor(private device?: any, private bvhBuffer?: any) {}

  /**
   * Binds a CPU spatial index used when {@link intersectRay} is called without
   * an explicit position array. Pass `null` to return to the no-data state.
   */
  public setCpuIndex(index: CpuSplatBVH | null): void {
    this.cpuIndex = index;
  }

  /**
   * Ray-AABB Slab intersection test.
   *
   * Delegates to the shared canonical implementation so the standalone
   * raycaster, the brute-force scan and the BVH traversal all compute the
   * exact same distance.
   */
  public intersectBox(
    ray: Ray,
    boxMin: [number, number, number],
    boxMax: [number, number, number]
  ): number | null {
    return rayBoxEntryDistance(ray, boxMin, boxMax);
  }

  /**
   * Nearest-splat ray query.
   *
   * - With an explicit `splatPositions` array this performs the direct
   *   point-by-point scan (the ground-truth oracle used by the lifecycle tests).
   * - Without positions but with a bound {@link CpuSplatBVH}, it traverses the
   *   index of the committed scene generation.
   * - With neither, it returns `null` (no scene data available).
   */
  public async intersectRay(
    ray: Ray,
    splatPositions?: Float32Array | null,
    generation?: number
  ): Promise<RaycastHit | null> {
    // An explicitly supplied position array always selects the direct scan,
    // including the empty-array -> null contract of the original API.
    if (splatPositions !== undefined && splatPositions !== null) {
      return this.bruteForceNearest(ray, splatPositions, generation);
    }

    if (this.cpuIndex) {
      const hit = this.cpuIndex.query(ray);
      if (hit && generation !== undefined) {
        hit.generation = generation;
      }
      return hit;
    }

    return null;
  }

  /**
   * Direct per-splat evaluation. This is the correctness oracle: every index
   * traversal result is required to match this function's hit index/distance.
   */
  public bruteForceNearest(
    ray: Ray,
    splatPositions: Float32Array,
    generation?: number
  ): RaycastHit | null {
    if (!splatPositions || splatPositions.length === 0) {
      return null;
    }

    let closestDist = Infinity;
    let hitIndex = -1;
    const numSplats = Math.floor(splatPositions.length / 3);
    const radius = 0.5;

    for (let i = 0; i < numSplats; i++) {
      const px = splatPositions[i * 3];
      const py = splatPositions[i * 3 + 1];
      const pz = splatPositions[i * 3 + 2];

      const dist = this.intersectBox(
        ray,
        [px - radius, py - radius, pz - radius],
        [px + radius, py + radius, pz + radius]
      );

      if (dist !== null && dist < closestDist) {
        closestDist = dist;
        hitIndex = i;
      }
    }

    if (hitIndex === -1) return null;

    const hitPos = new Float32Array([
      ray.origin[0] + ray.direction[0] * closestDist,
      ray.origin[1] + ray.direction[1] * closestDist,
      ray.origin[2] + ray.direction[2] * closestDist
    ]);

    const hit: RaycastHit = {
      splatIndex: hitIndex,
      distance: closestDist,
      position: hitPos
    };
    if (generation !== undefined) {
      hit.generation = generation;
    }
    return hit;
  }

  public destroy(): void {
    this.cpuIndex = null;
    if (this.bvhBuffer && typeof this.bvhBuffer.destroy === 'function') {
      try {
        this.bvhBuffer.destroy();
      } catch {
        // Teardown must never throw into the caller's lifecycle.
      }
    }
    this.bvhBuffer = undefined;
  }
}
