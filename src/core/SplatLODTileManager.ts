export interface SplatTileDescriptor {
  tileId: number;
  mortonStart: number;
  mortonEnd: number;
  center: [number, number, number];
  splatCount: number;
  /** lodLevel: 0 = Full detail, 1 = 50%, 2 = 25% */
  lodLevel: number;
  isResidentInVRAM: boolean;
  /** Scene generation this tile belongs to (stamped on registration). */
  generation?: number;
}

export interface TileCameraUpdate {
  generation: number;
  cameraPos: [number, number, number];
  nearDist: number;
  farDist: number;
  /** Priority order produced by the same update (closest first). */
  priorityOrder: SplatTileDescriptor[];
}

/**
 * Manages tile descriptors for a scene generation and keeps three concerns
 * strictly separate:
 *
 *  1. LOD level — derived purely from camera distance via {@link updateLOD}.
 *  2. Priority order — recomputed from the SAME camera position in the same
 *     pass, so LOD and streaming order can never disagree.
 *  3. VRAM residency (`isResidentInVRAM`) — streaming state owned by the caller;
 *     LOD/priority updates never write it. It only changes through
 *     {@link setResident} or registration/restore.
 *
 * Rebuild invalidation: {@link beginScene} advances the generation and drops
 * every descriptor from the previous scene, so a tile list can never mix two
 * scene generations. Residency flags can be captured before invalidation and
 * restored after re-registration via {@link captureResidency}/
 * {@link restoreResidency}.
 *
 * Sorting uses the original distance-only comparator with the engine's stable
 * sort, preserving insertion order for exact distance ties.
 */
export class SplatLODTileManager {
  private tiles: Map<number, SplatTileDescriptor> = new Map();
  private priorityOrder: SplatTileDescriptor[] = [];
  private lastUpdate: TileCameraUpdate | null = null;
  private maxTileCapacity: number;
  private sceneGeneration = 0;

  constructor(maxTileCapacity: number = 65536) {
    this.maxTileCapacity = maxTileCapacity;
  }

  /** Generation of the tiles currently held (0 before the first scene). */
  public get generation(): number {
    return this.sceneGeneration;
  }

  /** Configured soft capacity (advisory; registration stays permissive). */
  public get capacity(): number {
    return this.maxTileCapacity;
  }

  /** Number of registered tiles. */
  public tileCount(): number {
    return this.tiles.size;
  }

  /**
   * Advances to a new scene generation and invalidates all previous tiles.
   * Called after a scene rebuild commits so tile state tracks the index
   * lifecycle. Returns the new generation.
   */
  public beginScene(generation?: number): number {
    this.sceneGeneration =
      generation === undefined ? this.sceneGeneration + 1 : Math.max(0, Math.floor(generation));
    this.tiles.clear();
    this.priorityOrder = [];
    this.lastUpdate = null;
    return this.sceneGeneration;
  }

  /** Alias for {@link beginScene} with rebuild-invalidation vocabulary. */
  public invalidateForRebuild(generation?: number): number {
    return this.beginScene(generation);
  }

  /**
   * Registers a tile descriptor. The descriptor object is stored by reference
   * (as in the original API) so callers observing `getTile` see mutations.
   * Descriptors without an explicit generation are stamped with the current
   * scene generation.
   */
  registerTile(descriptor: SplatTileDescriptor): void {
    if (descriptor.generation === undefined) {
      descriptor.generation = this.sceneGeneration;
    }
    this.tiles.set(descriptor.tileId, descriptor);
    // Registration changes the candidate set; any cached priority order is stale.
    this.priorityOrder = [];
    this.lastUpdate = null;
  }

  /** Registers several tiles atomically from the caller's perspective. */
  registerTiles(descriptors: Iterable<SplatTileDescriptor>): void {
    for (const descriptor of descriptors) {
      this.registerTile(descriptor);
    }
  }

  getTile(tileId: number): SplatTileDescriptor | undefined {
    return this.tiles.get(tileId);
  }

  getAllTiles(): SplatTileDescriptor[] {
    return Array.from(this.tiles.values());
  }

  /**
   * Sets VRAM residency for a tile. This is the only mutator of
   * `isResidentInVRAM` besides registration and {@link restoreResidency}, so
   * camera-driven LOD refreshes cannot disturb resident/non-resident state.
   */
  setResident(tileId: number, isResidentInVRAM: boolean): boolean {
    const tile = this.tiles.get(tileId);
    if (!tile) {
      return false;
    }
    tile.isResidentInVRAM = isResidentInVRAM;
    return true;
  }

  /** Residency snapshot keyed by tileId (safe to hold across a rebuild). */
  captureResidency(): Map<number, boolean> {
    const snapshot = new Map<number, boolean>();
    for (const tile of this.tiles.values()) {
      snapshot.set(tile.tileId, tile.isResidentInVRAM);
    }
    return snapshot;
  }

  /** Restores residency flags from a {@link captureResidency} snapshot. */
  restoreResidency(snapshot: Map<number, boolean> | Record<number, boolean>): void {
    if (snapshot instanceof Map) {
      for (const [tileId, resident] of snapshot) {
        this.setResident(tileId, resident);
      }
    } else {
      for (const key of Object.keys(snapshot)) {
        this.setResident(Number(key), snapshot[key as unknown as number]);
      }
    }
  }

  /** Tile ids currently marked resident. */
  getResidentTileIds(): number[] {
    const ids: number[] = [];
    for (const tile of this.tiles.values()) {
      if (tile.isResidentInVRAM) {
        ids.push(tile.tileId);
      }
    }
    return ids;
  }

  private distanceTo(tile: SplatTileDescriptor, cameraPos: [number, number, number]): number {
    const dx = tile.center[0] - cameraPos[0];
    const dy = tile.center[1] - cameraPos[1];
    const dz = tile.center[2] - cameraPos[2];
    return Math.hypot(dx, dy, dz);
  }

  /**
   * Evaluates camera distance to each tile center and assigns dynamic LoD level.
   * Tiles closer than nearDist get LOD 0 (100% density).
   * Tiles between nearDist and farDist get LOD 1 (50% density).
   * Tiles beyond farDist get LOD 2 (25% density).
   *
   * The priority order is recomputed in the same pass from the same distances
   * and returned (closest first), so LOD and prioritisation are synchronised.
   * Residency flags are never touched.
   */
  updateLOD(
    cameraPos: [number, number, number],
    nearDist: number,
    farDist: number
  ): SplatTileDescriptor[] {
    const distances = new Map<number, number>();

    for (const tile of this.tiles.values()) {
      const dist = this.distanceTo(tile, cameraPos);
      distances.set(tile.tileId, dist);

      if (dist <= nearDist) {
        tile.lodLevel = 0;
      } else if (dist <= farDist) {
        tile.lodLevel = 1;
      } else {
        tile.lodLevel = 2;
      }
    }

    this.priorityOrder = Array.from(this.tiles.values()).sort((a, b) => {
      const distA = distances.get(a.tileId) as number;
      const distB = distances.get(b.tileId) as number;
      return distA - distB;
    });

    this.lastUpdate = {
      generation: this.sceneGeneration,
      cameraPos: [cameraPos[0], cameraPos[1], cameraPos[2]],
      nearDist,
      farDist,
      priorityOrder: this.priorityOrder
    };

    return this.priorityOrder.slice();
  }

  /**
   * Camera-move entry point: updates LOD and returns the synced priority list.
   * Equivalent to {@link updateLOD} with a UI-oriented name.
   */
  updateCamera(
    cameraPos: [number, number, number],
    nearDist: number,
    farDist: number
  ): SplatTileDescriptor[] {
    return this.updateLOD(cameraPos, nearDist, farDist);
  }

  /**
   * Sorts tiles by camera proximity for prioritised streaming/paging. Always
   * recomputes from the supplied camera so a fresh camera position is honored
   * even without a preceding {@link updateLOD}. Returns a fresh array.
   */
  prioritizeTiles(cameraPos: [number, number, number]): SplatTileDescriptor[] {
    return Array.from(this.tiles.values())
      .sort((a, b) => this.distanceTo(a, cameraPos) - this.distanceTo(b, cameraPos));
  }

  /** Priority order from the most recent {@link updateLOD} call (a copy). */
  getPriorityOrder(): SplatTileDescriptor[] {
    return this.priorityOrder.slice();
  }

  /** Parameters of the last LOD update, or null before the first. */
  getLastUpdate(): TileCameraUpdate | null {
    return this.lastUpdate;
  }

  /** Clears all tile state (used on scene teardown). */
  destroy(): void {
    this.tiles.clear();
    this.priorityOrder = [];
    this.lastUpdate = null;
  }
}
