import { rayBoxEntryDistance, RayLike } from './rayMath';
import { expandBits } from './morton';
import type { Ray, RaycastHit } from '../raycast/SplatRaycaster';

export interface CpuSplatBVHOptions {
  /**
   * Half-extent of the per-splat selection box. Must match the radius used by
   * the direct per-point oracle (the historical raycaster hard-codes 0.5).
   */
  radius?: number;
}

/**
 * A compact, deterministic, CPU-resident Linear BVH (Morton-ordered) over the
 * exact splat positions of one committed scene generation.
 *
 * Why a CPU index alongside the GPU LBVH:
 *  - In headless / CI environments there is no real WebGPU device, and the
 *    mock device only records dispatch calls; the query path must still return
 *    real, verifiable hits.
 *  - The index is built from an owned snapshot of the scene's positions at
 *    commit time, so it can never reference points from a superseded rebuild.
 *
 * Construction mirrors the GPU pipeline (Morton encode -> sort -> tree):
 * positions are Morton-coded against their center AABB, original splat ids are
 * sorted once by code (ties by id), and the sorted range is recursively split
 * at its midpoint. Node AABBs are the tight union of their descendant radius
 * boxes. Building uses no per-node arrays or sorts, so repeated rebuilds at
 * tens of thousands of points produce very little short-lived garbage and
 * stable per-round timing.
 *
 * Correctness contract: every leaf stores the same radius-`radius` box used by
 * the brute-force oracle and leaf tests call the shared slab routine. Internal
 * bounds are the tight union of children's boxes, so traversal pruning never
 * skips a leaf the oracle would hit. Selection uses the same distance value as
 * the scan and resolves exact-distance ties to the smallest original splat
 * index, matching the oracle's strict `<` first-wins scan.
 *
 * Nodes are stored as flat typed arrays pre-allocated for the full 2*N-1 tree.
 */
export class CpuSplatBVH {
  readonly splatCount: number;
  readonly radius: number;
  readonly nodeCount: number;
  readonly root: number;

  /** Per-node AABB minima/maxima, interleaved as [minX,minY,minZ, ...]. */
  private readonly minBounds: Float64Array;
  private readonly maxBounds: Float64Array;
  /** Child node indices; -1 for leaves. */
  private readonly leftChild: Int32Array;
  private readonly rightChild: Int32Array;
  /** Original splat index for leaf nodes; -1 for internal nodes. */
  private readonly leafSplat: Int32Array;

  /** Reused traversal stack (query is synchronous and non-reentrant). */
  private readonly traversalStack: number[] = [];

  private nextNode = 0;

  constructor(positions: Float32Array | ArrayLike<number>, options: CpuSplatBVHOptions = {}) {
    const count = Math.floor(positions.length / 3);
    this.splatCount = count;
    this.radius = options.radius ?? 0.5;

    const maxNodes = Math.max(1, count * 2 - 1);
    this.minBounds = new Float64Array(maxNodes * 3);
    this.maxBounds = new Float64Array(maxNodes * 3);
    this.leftChild = new Int32Array(maxNodes).fill(-1);
    this.rightChild = new Int32Array(maxNodes).fill(-1);
    this.leafSplat = new Int32Array(maxNodes).fill(-1);

    if (count === 0) {
      this.nodeCount = 0;
      this.root = -1;
      return;
    }

    // Center bounding box for Morton normalization (same quantization as the
    // shared CPU Morton helper).
    let boundsMinX = Infinity;
    let boundsMinY = Infinity;
    let boundsMinZ = Infinity;
    let boundsMaxX = -Infinity;
    let boundsMaxY = -Infinity;
    let boundsMaxZ = -Infinity;
    for (let i = 0; i < count; i++) {
      const x = positions[i * 3];
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2];
      if (x < boundsMinX) boundsMinX = x;
      if (y < boundsMinY) boundsMinY = y;
      if (z < boundsMinZ) boundsMinZ = z;
      if (x > boundsMaxX) boundsMaxX = x;
      if (y > boundsMaxY) boundsMaxY = y;
      if (z > boundsMaxZ) boundsMaxZ = z;
    }
    const extentX = boundsMaxX - boundsMinX || 1e-8;
    const extentY = boundsMaxY - boundsMinY || 1e-8;
    const extentZ = boundsMaxZ - boundsMinZ || 1e-8;

    const mortonCodes = new Uint32Array(count);
    const order: number[] = new Array(count);
    for (let i = 0; i < count; i++) {
      order[i] = i;
      const x = positions[i * 3];
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2];

      const nx = Math.min(Math.max((x - boundsMinX) / extentX, 0), 1);
      const ny = Math.min(Math.max((y - boundsMinY) / extentY, 0), 1);
      const nz = Math.min(Math.max((z - boundsMinZ) / extentZ, 0), 1);
      const qx = Math.min(Math.floor(nx * 1024), 1023);
      const qy = Math.min(Math.floor(ny * 1024), 1023);
      const qz = Math.min(Math.floor(nz * 1024), 1023);

      mortonCodes[i] = ((expandBits(qx) << 2) | (expandBits(qy) << 1) | expandBits(qz)) >>> 0;
    }

    // Single sort of original ids by Morton code (spatial locality), with a
    // stable id tie-break for coincident/duplicate codes.
    order.sort((a, b) => mortonCodes[a] - mortonCodes[b] || a - b);

    this.root = this.buildRange(order, 0, count, positions);
    this.nodeCount = this.nextNode;
  }

  /** Number of internal + leaf nodes actually allocated. */
  get size(): number {
    return this.nodeCount;
  }

  private allocNode(): number {
    return this.nextNode++;
  }

  /**
   * Builds the subtree covering `order[start:end]` (Morton-sorted). The split
   * is a range midpoint, so the tree stays balanced with depth O(log N) and
   * no extra per-node arrays are allocated.
   */
  private buildRange(
    order: number[],
    start: number,
    end: number,
    positions: ArrayLike<number>
  ): number {
    const node = this.allocNode();
    const base = node * 3;
    const radius = this.radius;

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let k = start; k < end; k++) {
      const id = order[k];
      const x = positions[id * 3];
      const y = positions[id * 3 + 1];
      const z = positions[id * 3 + 2];

      const bx0 = x - radius;
      const by0 = y - radius;
      const bz0 = z - radius;
      const bx1 = x + radius;
      const by1 = y + radius;
      const bz1 = z + radius;

      if (bx0 < minX) minX = bx0;
      if (by0 < minY) minY = by0;
      if (bz0 < minZ) minZ = bz0;
      if (bx1 > maxX) maxX = bx1;
      if (by1 > maxY) maxY = by1;
      if (bz1 > maxZ) maxZ = bz1;
    }

    this.minBounds[base] = minX;
    this.minBounds[base + 1] = minY;
    this.minBounds[base + 2] = minZ;
    this.maxBounds[base] = maxX;
    this.maxBounds[base + 1] = maxY;
    this.maxBounds[base + 2] = maxZ;

    if (end - start === 1) {
      // Leaf: the node AABB already is the splat's selection box.
      this.leafSplat[node] = order[start];
      return node;
    }

    const mid = (start + end) >> 1;
    const left = this.buildRange(order, start, mid, positions);
    const right = this.buildRange(order, mid, end, positions);

    this.leftChild[node] = left;
    this.rightChild[node] = right;
    this.leafSplat[node] = -1;
    return node;
  }

  /**
   * Traverses the hierarchy and returns the nearest intersecting splat using
   * the same selection rule as the direct scan.
   */
  query(ray: Ray | RayLike): RaycastHit | null {
    if (this.root < 0 || this.splatCount === 0) {
      return null;
    }

    let bestDistance = Infinity;
    let bestIndex = -1;

    const stack = this.traversalStack;
    stack.length = 0;
    stack.push(this.root);

    while (stack.length > 0) {
      const node = stack.pop() as number;
      const base = node * 3;

      // Tight-AABB pruning with the identical slab test the oracle applies.
      const distance = rayBoxEntryDistance(ray, this.minBounds, this.maxBounds, base);
      if (distance === null) {
        continue;
      }

      const leafIndex = this.leafSplat[node];
      if (leafIndex >= 0) {
        // For a leaf node `distance` is exactly the per-splat box distance the
        // brute-force loop computes for this original splat index.
        if (
          distance < bestDistance ||
          (distance === bestDistance && leafIndex < bestIndex)
        ) {
          bestDistance = distance;
          bestIndex = leafIndex;
        }
        continue;
      }

      const left = this.leftChild[node];
      const right = this.rightChild[node];
      if (left >= 0) stack.push(left);
      if (right >= 0) stack.push(right);
    }

    if (bestIndex < 0 || !Number.isFinite(bestDistance)) {
      return null;
    }

    const hitPosition = new Float32Array([
      ray.origin[0] + ray.direction[0] * bestDistance,
      ray.origin[1] + ray.direction[1] * bestDistance,
      ray.origin[2] + ray.direction[2] * bestDistance
    ]);

    return {
      splatIndex: bestIndex,
      distance: bestDistance,
      position: hitPosition
    };
  }
}
