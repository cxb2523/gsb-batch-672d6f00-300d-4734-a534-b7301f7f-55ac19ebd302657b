import { BVHOptions } from './types';
import { mortonShader } from '../shaders/morton.wgsl';
import { radixSortShader } from '../shaders/radixSort.wgsl';
import { bvhBuildShader } from '../shaders/bvhBuild.wgsl';
import { SplatRaycaster, Ray, RaycastHit } from '../raycast/SplatRaycaster';
import { CpuSplatBVH } from './CpuSplatBVH';

/**
 * One immutable, committed scene generation.
 *
 * A scene snapshot becomes visible to queries only after the whole GPU build
 * has been submitted and awaited AND the CPU index has been constructed.
 * Because the object is never mutated after publication, a query in flight
 * against an older generation keeps resolving a complete, consistent index
 * even while the next rebuild is running.
 */
export interface SceneIndex {
  /** Monotonically increasing generation (1 for the first committed build). */
  generation: number;
  splatCount: number;
  /** GPU BVH node buffer owned by this generation (destroyed on supersede/destroy). */
  bvhBuffer: GPUBuffer;
  /** Owned CPU copy of the splat centers this index was built from. */
  positions: Float32Array | null;
  /** CPU spatial index used by lifecycle-bound ray queries. */
  cpuIndex: CpuSplatBVH | null;
}

export interface BVHResourceStats {
  generation: number;
  buildsCompleted: number;
  buildsInFlight: number;
  /** Number of build calls queued/running behind the serialization chain. */
  buildQueueDepth: number;
  /** GPUBuffer allocations performed by this builder (one per createBuffer). */
  buffersCreated: number;
  /** GPUBuffer destroy() calls issued through leases (exactly one per lease). */
  buffersDestroyed: number;
  /** Leases whose buffer is still live (current index + any in-flight build). */
  liveBufferCount: number;
  /** Bytes backing live leases. */
  liveBytes: number;
  /** Cumulative allocated bytes across all leases. */
  totalBytesCreated: number;
  /** Cumulative bytes released across all leases. */
  totalBytesDestroyed: number;
  hasCommittedIndex: boolean;
  destroyed: boolean;
}

export interface BuildInput {
  centerBuffer: GPUBuffer;
  count: number;
  boundsBuffer?: GPUBuffer | null;
  /**
   * CPU copy of the splat centers. When supplied it is snapshotted into the
   * committed generation and used by subsequent lifecycle-bound queries.
   * `splatPositions` and `positions` are accepted as aliases.
   */
  splatPositions?: Float32Array | null;
  positions?: Float32Array | null;
  /** Selection-box radius for the CPU index (defaults to the oracle's 0.5). */
  radius?: number;
}

interface BufferLease {
  buffer: GPUBuffer;
  role: string;
  size: number;
  released: boolean;
}

interface GpuUsageLike {
  STORAGE: number;
  COPY_SRC: number;
  COPY_DST: number;
  UNIFORM: number;
}

const DEFAULT_GPU_USAGE: GpuUsageLike = {
  STORAGE: 128,
  COPY_SRC: 4,
  COPY_DST: 8,
  UNIFORM: 64
};

function resolveGpuUsage(): GpuUsageLike {
  const globalUsage = (globalThis as unknown as { GPUBufferUsage?: Partial<GpuUsageLike> }).GPUBufferUsage;
  if (!globalUsage) {
    return DEFAULT_GPU_USAGE;
  }
  return {
    STORAGE: globalUsage.STORAGE ?? DEFAULT_GPU_USAGE.STORAGE,
    COPY_SRC: globalUsage.COPY_SRC ?? DEFAULT_GPU_USAGE.COPY_SRC,
    COPY_DST: globalUsage.COPY_DST ?? DEFAULT_GPU_USAGE.COPY_DST,
    UNIFORM: globalUsage.UNIFORM ?? DEFAULT_GPU_USAGE.UNIFORM
  };
}

const QUEUE_DONE_METHOD = 'onSubmittedWorkDone' as const;

export class BVHBuilder {
  private device: GPUDevice;
  private options: BVHOptions;
  private mortonPipeline!: GPUComputePipeline;
  private radixSortPipeline!: GPUComputePipeline;
  private bvhPipeline!: GPUComputePipeline;
  private raycaster: SplatRaycaster;

  /**
   * Serializes rebuilds. Every build runs as a link in this chain, so two
   * overlapping `build()` calls can never interleave pipeline dispatches or
   * overwrite a shared committed pointer. Completion order equals call order;
   * after two back-to-back rebuilds the second (last started) is the committed
   * scene, matching the "last completed scene wins" concurrency contract.
   */
  private buildChain: Promise<void> = Promise.resolve();
  private queuedBuilds = 0;
  private buildsInFlight = 0;
  private buildsCompleted = 0;

  private generation = 0;
  private committedScene: SceneIndex | null = null;
  /** Lease for {@link committedScene.bvhBuffer}; the only retained GPU index. */
  private committedIndexLease: BufferLease | null = null;

  private positionMirror: Float32Array | null = null;
  private destroyed = false;

  /** All currently unreleased buffer leases (scratch of running builds + index). */
  private liveLeases: Set<BufferLease> = new Set();
  private buffersCreated = 0;
  private buffersDestroyed = 0;
  private totalBytesCreated = 0;
  private totalBytesDestroyed = 0;

  constructor(device: GPUDevice, options: BVHOptions = {}) {
    this.device = device;
    this.options = options;
    this.raycaster = new SplatRaycaster(device);
    this.initPipelines();
  }

  private initPipelines(): void {
    this.mortonPipeline = this.device.createComputePipeline({
      label: 'Morton Code Generator Pipeline',
      layout: 'auto',
      compute: {
        module: this.device.createShaderModule({ code: mortonShader }),
        entryPoint: 'main'
      }
    });

    this.radixSortPipeline = this.device.createComputePipeline({
      label: 'Bitonic Radix Sort Pipeline',
      layout: 'auto',
      compute: {
        module: this.device.createShaderModule({ code: radixSortShader }),
        entryPoint: 'main'
      }
    });

    this.bvhPipeline = this.device.createComputePipeline({
      label: 'Radix Tree BVH Construction Pipeline',
      layout: 'auto',
      compute: {
        module: this.device.createShaderModule({ code: bvhBuildShader }),
        entryPoint: 'main'
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle / observability
  // ---------------------------------------------------------------------------

  /** The committed index the current scene's queries resolve against. */
  public get currentIndex(): SceneIndex | null {
    return this.committedScene;
  }

  public getCurrentIndex(): SceneIndex | null {
    return this.committedScene;
  }

  /** Monotonically increasing scene generation (0 before the first commit). */
  public get sceneGeneration(): number {
    return this.generation;
  }

  public getGeneration(): number {
    return this.generation;
  }

  /** Owned CPU positions of the committed scene, or null before first build. */
  public getCurrentSplatPositions(): Float32Array | null {
    return this.committedScene?.positions ?? null;
  }

  /** CPU BVH of the committed scene, or null when no positions were supplied. */
  public getCurrentCpuIndex(): CpuSplatBVH | null {
    return this.committedScene?.cpuIndex ?? null;
  }

  /**
   * Registers a CPU position mirror used by builds that do not carry an
   * explicit position array. The array is copied so later caller mutation
   * cannot corrupt a committed scene.
   */
  public setSplatPositions(positions: Float32Array | null): void {
    this.positionMirror = positions ? new Float32Array(positions) : null;
  }

  public getSplatPositions(): Float32Array | null {
    return this.positionMirror ? new Float32Array(this.positionMirror) : null;
  }

  public getResourceStats(): BVHResourceStats {
    let liveBytes = 0;
    for (const lease of this.liveLeases) {
      liveBytes += lease.size;
    }
    return {
      generation: this.generation,
      buildsCompleted: this.buildsCompleted,
      buildsInFlight: this.buildsInFlight,
      buildQueueDepth: this.queuedBuilds + this.buildsInFlight,
      buffersCreated: this.buffersCreated,
      buffersDestroyed: this.buffersDestroyed,
      liveBufferCount: this.liveLeases.size,
      liveBytes,
      totalBytesCreated: this.totalBytesCreated,
      totalBytesDestroyed: this.totalBytesDestroyed,
      hasCommittedIndex: this.committedScene !== null,
      destroyed: this.destroyed
    };
  }

  // ---------------------------------------------------------------------------
  // Build
  // ---------------------------------------------------------------------------

  public async buildHierarchy(
    splatCenterBuffer: GPUBuffer,
    numSplats: number,
    boundsBuffer?: GPUBuffer | null,
    splatPositions?: Float32Array | null,
    radius?: number
  ): Promise<GPUBuffer> {
    if (!Number.isInteger(numSplats) || numSplats <= 0) {
      throw new RangeError(`Invalid splat count: ${numSplats}. Expected positive integer.`);
    }
    if (splatPositions !== undefined && splatPositions !== null && splatPositions.length !== numSplats * 3) {
      throw new RangeError(
        `Invalid splat position array: expected ${numSplats * 3} floats for ${numSplats} splats, received ${splatPositions.length}.`
      );
    }
    if (this.destroyed) {
      throw new Error('BVHBuilder has been destroyed; no further builds are permitted.');
    }

    const positions = splatPositions ?? null;

    // Enqueue behind the existing chain. The returned promise belongs to this
    // call only; the chain tail swallows rejection so one failed rebuild never
    // poisons subsequent rebuilds.
    this.queuedBuilds++;
    const task = this.buildChain.then(() => {
      this.queuedBuilds = Math.max(0, this.queuedBuilds - 1);
      return this.runBuild(splatCenterBuffer, numSplats, boundsBuffer ?? null, positions, radius ?? 0.5);
    });
    this.buildChain = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  public async build(splats: BuildInput): Promise<GPUBuffer>;
  public async build(
    centerBuffer: GPUBuffer,
    numSplats: number,
    boundsBuffer?: GPUBuffer | null,
    splatPositions?: Float32Array | null,
    radius?: number
  ): Promise<GPUBuffer>;
  public async build(
    input: BuildInput | GPUBuffer,
    numSplats?: number,
    boundsBuffer?: GPUBuffer | null,
    splatPositions?: Float32Array | null,
    radius?: number
  ): Promise<GPUBuffer> {
    // Object form (documented API): build({ centerBuffer, count, boundsBuffer, ... }).
    if (input !== null && typeof input === 'object' && 'centerBuffer' in input && 'count' in input) {
      const splats = input as BuildInput;
      const positions = splats.splatPositions ?? splats.positions ?? this.positionMirror ?? null;
      return this.buildHierarchy(
        splats.centerBuffer,
        splats.count,
        splats.boundsBuffer ?? null,
        positions,
        splats.radius
      );
    }

    // Positional form: build(centerBuffer, count, boundsBuffer?, positions?, radius?).
    return this.buildHierarchy(
      input as GPUBuffer,
      numSplats as number,
      boundsBuffer ?? null,
      splatPositions ?? null,
      radius
    );
  }

  /** Alias for {@link build} with the lifecycle vocabulary. */
  public async rebuild(splats: BuildInput): Promise<GPUBuffer> {
    return this.build(splats);
  }

  private createLease(size: number, usage: number, role: string): BufferLease {
    // Some mock devices / callers may hand back a buffer whose size accounting
    // is irrelevant; always request at least 4 bytes so GPU usage flags and
    // mocks behave. Real buffers use the exact requested size.
    const safeSize = Math.max(Math.floor(size), 4);
    const buffer = this.device.createBuffer({ size: safeSize, usage });
    const lease: BufferLease = { buffer, role, size: safeSize, released: false };
    this.liveLeases.add(lease);
    this.buffersCreated++;
    this.totalBytesCreated += safeSize;
    return lease;
  }

  /**
   * Releases a lease exactly once and issues exactly one `destroy()` call on
   * its buffer. Lease-level idempotency keeps accounting linear and exact even
   * when `destroy()` races an in-flight build's cleanup.
   */
  private releaseLease(lease: BufferLease | null | undefined): void {
    if (!lease || lease.released) {
      return;
    }
    lease.released = true;
    this.liveLeases.delete(lease);
    this.buffersDestroyed++;
    this.totalBytesDestroyed += lease.size;
    const destroy = (lease.buffer as unknown as { destroy?: () => void }).destroy;
    if (typeof destroy === 'function') {
      destroy.call(lease.buffer);
    }
  }

  private async runBuild(
    splatCenterBuffer: GPUBuffer,
    numSplats: number,
    boundsBuffer: GPUBuffer | null,
    explicitPositions: Float32Array | null,
    radius: number
  ): Promise<GPUBuffer> {
    if (this.destroyed) {
      throw new Error('BVHBuilder has been destroyed before the build started.');
    }

    const usage = resolveGpuUsage();
    this.buildsInFlight++;

    const scratchLeases: BufferLease[] = [];
    let outputLease: BufferLease | null = null;
    let committed = false;

    try {
      // ---- Per-build GPU resources (same layout/usage as the original) ----
      const mortonLease = this.createLease(numSplats * 4, usage.STORAGE | usage.COPY_SRC, 'morton-codes');
      const indicesLease = this.createLease(numSplats * 4, usage.STORAGE | usage.COPY_SRC, 'splat-indices');
      const mortonOutLease = this.createLease(numSplats * 4, usage.STORAGE | usage.COPY_SRC, 'morton-codes-out');
      const indicesOutLease = this.createLease(numSplats * 4, usage.STORAGE | usage.COPY_SRC, 'splat-indices-out');
      outputLease = this.createLease(
        (numSplats - 1) * 32,
        usage.STORAGE | usage.COPY_SRC,
        'bvh-nodes'
      );
      const stepUniformsLease = this.createLease(16, usage.UNIFORM | usage.COPY_DST, 'sort-step-uniforms');

      scratchLeases.push(
        mortonLease,
        indicesLease,
        mortonOutLease,
        indicesOutLease,
        stepUniformsLease
      );

      const mortonBuffer = mortonLease.buffer;
      const indicesBuffer = indicesLease.buffer;
      const mortonOutBuffer = mortonOutLease.buffer;
      const indicesOutBuffer = indicesOutLease.buffer;
      const bvhNodesBuffer = outputLease.buffer;
      const stepUniformsBuffer = stepUniformsLease.buffer;

      // The Morton shader binds a SceneBounds uniform (two vec3s with 16-byte
      // member stride -> 32 bytes). Callers normally supply their own buffer;
      // when omitted we derive conservative bounds from the position snapshot.
      let boundsResource: GPUBuffer = boundsBuffer as GPUBuffer;
      if (!boundsResource) {
        const boundsLease = this.createLease(32, usage.UNIFORM | usage.COPY_DST, 'scene-bounds-uniform');
        scratchLeases.push(boundsLease);
        const boundsBytes = new ArrayBuffer(32);
        const boundsFloats = new Float32Array(boundsBytes);
        let minX = -1;
        let minY = -1;
        let minZ = -1;
        let maxX = 1;
        let maxY = 1;
        let maxZ = 1;
        const sourceForBounds = explicitPositions ?? this.positionMirror;
        if (sourceForBounds && sourceForBounds.length >= 3) {
          minX = Infinity;
          minY = Infinity;
          minZ = Infinity;
          maxX = -Infinity;
          maxY = -Infinity;
          maxZ = -Infinity;
          const countForBounds = Math.floor(sourceForBounds.length / 3);
          for (let i = 0; i < countForBounds; i++) {
            const x = sourceForBounds[i * 3];
            const y = sourceForBounds[i * 3 + 1];
            const z = sourceForBounds[i * 3 + 2];
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (z < minZ) minZ = z;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
            if (z > maxZ) maxZ = z;
          }
          const eps = 1e-6;
          if (maxX - minX < eps) {
            minX -= eps;
            maxX += eps;
          }
          if (maxY - minY < eps) {
            minY -= eps;
            maxY += eps;
          }
          if (maxZ - minZ < eps) {
            minZ -= eps;
            maxZ += eps;
          }
        }
        // WGSL vec3 members sit at offsets 0 and 16.
        boundsFloats[0] = minX;
        boundsFloats[1] = minY;
        boundsFloats[2] = minZ;
        boundsFloats[4] = maxX;
        boundsFloats[5] = maxY;
        boundsFloats[6] = maxZ;
        this.device.queue.writeBuffer(boundsLease.buffer, 0, boundsBytes);
        boundsResource = boundsLease.buffer;
      }

      const commandEncoder = this.device.createCommandEncoder();

      const mortonBindGroup = this.device.createBindGroup({
        layout: this.mortonPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: splatCenterBuffer } },
          { binding: 1, resource: { buffer: mortonBuffer } },
          { binding: 2, resource: { buffer: indicesBuffer } },
          { binding: 3, resource: { buffer: boundsResource } }
        ]
      });

      const workgroups = Math.ceil(numSplats / 256);
      const mortonPass = commandEncoder.beginComputePass({ label: 'Morton Compute Pass' });
      mortonPass.setPipeline(this.mortonPipeline);
      mortonPass.setBindGroup(0, mortonBindGroup);
      mortonPass.dispatchWorkgroups(workgroups);
      mortonPass.end();

      let nextPow2 = 1;
      while (nextPow2 < numSplats) {
        nextPow2 <<= 1;
      }

      let currentInMorton = mortonBuffer;
      let currentInIndices = indicesBuffer;
      let currentOutMorton = mortonOutBuffer;
      let currentOutIndices = indicesOutBuffer;

      for (let stage = 2; stage <= nextPow2; stage <<= 1) {
        for (let step = stage >> 1; step > 0; step >>= 1) {
          this.device.queue.writeBuffer(
            stepUniformsBuffer,
            0,
            new Uint32Array([numSplats, stage, step, 1])
          );

          const sortBindGroup = this.device.createBindGroup({
            layout: this.radixSortPipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: currentInMorton } },
              { binding: 1, resource: { buffer: currentInIndices } },
              { binding: 2, resource: { buffer: currentOutMorton } },
              { binding: 3, resource: { buffer: currentOutIndices } },
              { binding: 4, resource: { buffer: stepUniformsBuffer } }
            ]
          });

          const sortPass = commandEncoder.beginComputePass({
            label: `Bitonic Sort Pass stage ${stage} step ${step}`
          });
          sortPass.setPipeline(this.radixSortPipeline);
          sortPass.setBindGroup(0, sortBindGroup);
          sortPass.dispatchWorkgroups(workgroups);
          sortPass.end();

          const tempM = currentInMorton;
          currentInMorton = currentOutMorton;
          currentOutMorton = tempM;

          const tempI = currentInIndices;
          currentInIndices = currentOutIndices;
          currentOutIndices = tempI;
        }
      }

      const finalSortedMortonBuffer = currentInMorton;

      const bvhBindGroup = this.device.createBindGroup({
        layout: this.bvhPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: finalSortedMortonBuffer } },
          { binding: 1, resource: { buffer: bvhNodesBuffer } }
        ]
      });

      const bvhPass = commandEncoder.beginComputePass({ label: 'BVH Compute Pass' });
      bvhPass.setPipeline(this.bvhPipeline);
      bvhPass.setBindGroup(0, bvhBindGroup);
      bvhPass.dispatchWorkgroups(workgroups);
      bvhPass.end();

      this.device.queue.submit([commandEncoder.finish()]);

      const queue = this.device.queue as unknown as {
        onSubmittedWorkDone?: () => Promise<void>;
      };
      if (typeof queue[QUEUE_DONE_METHOD] === 'function') {
        await queue[QUEUE_DONE_METHOD].call(this.device.queue);
      }

      // A destroy() while GPU work was in flight invalidates the build: never
      // publish a half-dead lifecycle.
      if (this.destroyed) {
        throw new Error('BVHBuilder was destroyed before the build could be committed.');
      }

      // ---- CPU index for this exact generation ---------------------------
      // The position array is snapshotted (copied) so the committed scene is
      // immune to later mutation of the caller's array and to subsequent
      // rebuilds. The CPU BVH is built from these original indices directly,
      // so query hit indices are always indices into the current scene array.
      const sourcePositions = explicitPositions ?? this.positionMirror;
      const snapshotPositions = sourcePositions ? new Float32Array(sourcePositions) : null;
      const cpuIndex = snapshotPositions ? new CpuSplatBVH(snapshotPositions, { radius }) : null;

      // ---- Scratch GPU resources are fully released now ------------------
      // All four sort/Morton arrays and the uniform buffer are temporary; the
      // final sorted mapping is already reflected in the CPU index (which uses
      // original splat ids), so no scratch buffer needs to survive commit.
      for (const lease of scratchLeases) {
        this.releaseLease(lease);
      }
      scratchLeases.length = 0;

      const nextGeneration = this.generation + 1;
      const nextScene: SceneIndex = {
        generation: nextGeneration,
        splatCount: numSplats,
        bvhBuffer: bvhNodesBuffer,
        positions: snapshotPositions,
        cpuIndex
      };

      this.commitScene(nextScene, outputLease);
      committed = true;
      return bvhNodesBuffer;
    } finally {
      // Failed/aborted builds release every lease they still own. Successful
      // builds already released scratch leases and transferred the output
      // lease to the committed scene, so this is a no-op for them.
      for (const lease of scratchLeases) {
        this.releaseLease(lease);
      }
      if (outputLease && !committed) {
        this.releaseLease(outputLease);
      }
      this.buildsInFlight = Math.max(0, this.buildsInFlight - 1);
    }
  }

  /**
   * Atomically publishes a completed generation and retires the previous
   * scene's retained index buffer. Queries only ever read `committedScene`,
   * a reference replaced in a single synchronous assignment.
   */
  private commitScene(nextScene: SceneIndex, outputLease: BufferLease): void {
    if (this.destroyed) {
      this.releaseLease(outputLease);
      throw new Error('BVHBuilder has been destroyed; the build cannot be committed.');
    }

    const previousLease = this.committedIndexLease;
    this.committedScene = nextScene;
    this.committedIndexLease = outputLease;
    this.generation = nextScene.generation;
    this.buildsCompleted++;

    if (previousLease && previousLease !== outputLease) {
      // The superseded scene's GPU index is released immediately: retained
      // VRAM stays O(1) per builder regardless of rebuild count.
      this.releaseLease(previousLease);
    }
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  /**
   * Ray query.
   *
   * - When `splatPositions` is provided the historical direct scan runs over
   *   exactly that array (the ground-truth oracle path).
   * - Otherwise the query is bound to the builder's scene lifecycle: it waits
   *   for any rebuild currently queued/running to settle (the "wait for
   *   completion" concurrency option) and then traverses the committed
   *   generation's CPU BVH. It can never read a partially built index because
   *   scenes are published only after the build fully completes.
   */
  public async query(ray: Ray, splatPositions?: Float32Array | null): Promise<RaycastHit | null> {
    if (splatPositions !== undefined && splatPositions !== null) {
      return this.raycaster.intersectRay(ray, splatPositions);
    }

    if (this.destroyed) {
      return null;
    }

    // Join the serialization chain: if a rebuild is in flight the query waits
    // for it (and any queued rebuilds ahead of it), then resolves the latest
    // atomically committed scene. With no build in flight this is one microtask.
    await this.buildChain;

    if (this.destroyed) {
      return null;
    }

    const scene = this.committedScene;
    if (!scene) {
      return null;
    }

    if (scene.cpuIndex) {
      const hit = scene.cpuIndex.query(ray);
      if (hit) {
        hit.generation = scene.generation;
      }
      return hit;
    }

    if (scene.positions) {
      return this.raycaster.intersectRay(ray, scene.positions, scene.generation);
    }

    return null;
  }

  /** Lifecycle-bound query with an explicit name for readability. */
  public queryScene(ray: Ray): Promise<RaycastHit | null> {
    return this.query(ray);
  }

  public async frustumCull(
    camera: { projectionMatrix: Float32Array; viewMatrix: Float32Array },
    splatPositions?: Float32Array
  ): Promise<Uint32Array> {
    const positions =
      splatPositions ?? this.committedScene?.positions ?? this.positionMirror ?? null;
    if (!positions || positions.length === 0) {
      return new Uint32Array(0);
    }
    const numSplats = Math.floor(positions.length / 3);
    const visible: number[] = [];

    // Simple bounding sphere test in view-space
    for (let i = 0; i < numSplats; i++) {
      const x = positions[i * 3];
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2];

      // Transform by viewMatrix (assuming row-major 4x4)
      const vz = camera.viewMatrix[2] * x + camera.viewMatrix[6] * y + camera.viewMatrix[10] * z + camera.viewMatrix[14];

      // Near and far plane test
      if (vz < 0.1 && vz > -1000.0) {
        visible.push(i);
      }
    }

    return new Uint32Array(visible);
  }

  // ---------------------------------------------------------------------------
  // Teardown
  // ---------------------------------------------------------------------------

  /**
   * Terminates the lifecycle and releases every buffer the builder owns: the
   * committed index plus any leases still live (e.g. an in-flight build whose
   * finally block will perform idempotent no-op releases afterwards). Safe to
   * call multiple times and never throws for mock/teardown devices.
   */
  public destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;

    this.committedScene = null;
    if (this.committedIndexLease) {
      this.releaseLease(this.committedIndexLease);
      this.committedIndexLease = null;
    }

    for (const lease of Array.from(this.liveLeases)) {
      this.releaseLease(lease);
    }

    this.positionMirror = null;
    this.raycaster.destroy();
  }
}
