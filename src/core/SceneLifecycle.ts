import { BVHBuilder, BuildInput, BVHResourceStats, SceneIndex } from './BVHBuilder';
import { BVHOptions } from './types';
import { SplatLODTileManager, SplatTileDescriptor } from './SplatLODTileManager';
import type { Ray, RaycastHit } from '../raycast/SplatRaycaster';

/**
 * Input for a unified scene load. The index build and the tile catalog are
 * bound to the same generation: after the BVH commits, the tile manager is
 * invalidated to that generation and the supplied tiles are registered.
 */
export interface SceneLoadInput extends BuildInput {
  /** Tiles describing the new scene's Morton ranges / LOD centers. */
  tiles?: SplatTileDescriptor[];
  /**
   * Residency flags to restore after tile re-registration, typically captured
   * from the previous generation via `tiles.captureResidency()`.
   */
  residency?: Map<number, boolean> | Record<number, boolean>;
}

export interface SceneLifecycleOptions {
  builderOptions?: BVHOptions;
  maxTileCapacity?: number;
  /** Inject an existing tile manager (e.g. one shared with the UI layer). */
  tileManager?: SplatLODTileManager;
}

/**
 * The single lifecycle owner for a Gaussian-splat scene.
 *
 * Invariants enforced across the three subsystems named in the task:
 *  - **One generation per scene.** A successful `loadScene` commits a new
 *    {@link SceneIndex} in the {@link BVHBuilder} and advances the
 *    {@link SplatLODTileManager} to the same generation. Queries resolve only
 *    against the committed index; tiles describe only the current scene.
 *  - **Atomic rebuild hand-off.** The builder serializes rebuilds and publishes
 *    snapshots atomically; queries issued during a rebuild wait for the chain
 *    and then read the complete new scene (or the last committed one when an
 *    explicit-position scan is used).
 *  - **Residency survives camera updates.** `updateCamera` only changes LOD and
 *    priority; `isResidentInVRAM` is preserved and can be carried across
 *    rebuilds with capture/restore.
 *  - **Bounded resources.** Superseded index buffers are destroyed on commit
 *    and every scratch lease is released at build end; `destroy()` releases
 *    the current index and all remaining leases plus tile state.
 */
export class SplatSceneLifecycle {
  readonly builder: BVHBuilder;
  readonly tiles: SplatLODTileManager;

  constructor(device: GPUDevice, options: SceneLifecycleOptions = {}) {
    this.builder = new BVHBuilder(device, options.builderOptions ?? {});
    this.tiles = options.tileManager ?? new SplatLODTileManager(options.maxTileCapacity ?? 65536);
  }

  /** Current scene generation shared by index and tiles. */
  get generation(): number {
    return this.builder.sceneGeneration;
  }

  get resourceStats(): BVHResourceStats {
    return this.builder.getResourceStats();
  }

  get currentIndex(): SceneIndex | null {
    return this.builder.currentIndex;
  }

  /**
   * Builds the index for a new scene and synchronises the tile catalog to the
   * same generation. Old tiles are invalidated; old index GPU resources are
   * released by the builder on commit.
   */
  async loadScene(input: SceneLoadInput): Promise<SceneIndex> {
    await this.builder.build(input);
    const scene = this.builder.currentIndex;
    if (!scene) {
      throw new Error('Scene build completed but no index was committed.');
    }

    // Bind the tile lifecycle to the index generation exactly.
    this.tiles.beginScene(scene.generation);
    if (input.tiles && input.tiles.length > 0) {
      this.tiles.registerTiles(input.tiles);
    }
    if (input.residency) {
      this.tiles.restoreResidency(input.residency);
    }

    return scene;
  }

  /**
   * Camera move: refreshes every tile's LOD level and returns the priority
   * list ordered by current distance. Residency flags are untouched.
   */
  updateCamera(
    cameraPos: [number, number, number],
    nearDist: number,
    farDist: number
  ): SplatTileDescriptor[] {
    return this.tiles.updateLOD(cameraPos, nearDist, farDist);
  }

  /** Priority ordering for an arbitrary camera position. */
  prioritize(cameraPos: [number, number, number]): SplatTileDescriptor[] {
    return this.tiles.prioritizeTiles(cameraPos);
  }

  setTileResident(tileId: number, resident: boolean): boolean {
    return this.tiles.setResident(tileId, resident);
  }

  captureResidency(): Map<number, boolean> {
    return this.tiles.captureResidency();
  }

  /** Lifecycle-bound ray selection against the current scene. */
  query(ray: Ray): Promise<RaycastHit | null> {
    return this.builder.query(ray);
  }

  /** Direct oracle query over an explicit position array (tests/debug). */
  queryDirect(ray: Ray, positions: Float32Array): Promise<RaycastHit | null> {
    return this.builder.query(ray, positions);
  }

  /**
   * Full teardown: releases all index/scratch GPU leases and clears tiles.
   * Idempotent.
   */
  destroy(): void {
    this.builder.destroy();
    this.tiles.destroy();
  }
}
