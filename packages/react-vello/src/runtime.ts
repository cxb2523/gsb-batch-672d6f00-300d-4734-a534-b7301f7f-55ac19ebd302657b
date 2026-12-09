import { BinaryWriter, type GrowBuffer, growDetached } from "./binaryWriter";
import { colorToCss, paintToRgba, rgbaToCss } from "./color";
import { encodeFrame, getLastFrameOpCount } from "./encoder";
import { resolveCornerRadius } from "./geometry";
import {
  IDENTITY_MATRIX,
  invertTransform,
  multiplyTransforms,
  transformPoint,
} from "./mat3";
import {
  resolveHitSlop,
  resolveImageOrigin,
  resolveImageSize,
  resolveNodeTransform,
  resolveRectOrigin,
  resolveRectSize,
  resolveTextOrigin,
} from "./nodeProps";
import { FrameStatsCollector } from "./stats";
import type {
  CanvasDragEvent,
  CanvasPointerEvent,
  CanvasProps,
  ClipPathProps,
  GroupProps,
  ImageProps,
  LinearGradientProps,
  MaskProps,
  Mat3,
  NodeProps,
  NodeRef,
  Paint,
  PathProps,
  RadialGradientProps,
  RectProps,
  SceneNodeHandle,
  TextProps,
  Vec2,
} from "./types";

const LINE_SPLIT_REGEX = /\r?\n/;
const WHITESPACE_SPLIT_REGEX = /\s+/;

let strictModeEnabled = false;

export function setStrictMode(value: boolean): void {
  strictModeEnabled = value;
}

export type HostType =
  | "Canvas"
  | "Group"
  | "Rect"
  | "Path"
  | "Text"
  | "Image"
  | "LinearGradient"
  | "RadialGradient"
  | "Mask"
  | "ClipPath";

export interface HostPropsMap {
  Canvas: CanvasProps;
  Group: GroupProps;
  Rect: RectProps;
  Path: PathProps;
  Text: TextProps;
  Image: ImageProps;
  LinearGradient: LinearGradientProps;
  RadialGradient: RadialGradientProps;
  Mask: MaskProps;
  ClipPath: ClipPathProps;
}

export type HostProps = HostPropsMap[HostType];

export interface SceneNode<T extends HostType = HostType> extends NodeRef {
  type: T;
  props: HostPropsMap[T];
  children: SceneNode[];
  parent: SceneNode | null;
  handle: SceneNodeHandle;
  dragOffset: Vec2;
  draggingPointerId: number | null;
}

let nodeCounter = 0;

export function createSceneNode<T extends HostType>(
  type: T,
  props: HostPropsMap[T]
): SceneNode<T> {
  const handle = { id: `node-${++nodeCounter}` };
  const node: SceneNode<T> = {
    type,
    props,
    children: [],
    parent: null,
    handle,
    id: handle.id,
    dragOffset: [0, 0],
    draggingPointerId: null,
    getLocalTransform: () => getNodeLocalTransform(node),
    getWorldTransform: () => getNodeWorldTransform(node),
    getLocalBounds: () => getNodeLocalBounds(node),
    getWorldBounds: () => getNodeWorldBounds(node),
  };

  return node;
}

interface RectHitRegion {
  kind: "Rect";
  node: SceneNode<"Rect">;
  transform: Mat3;
  origin: Vec2;
  size: Vec2;
  radius: number;
}

type HitRegion = RectHitRegion;

interface HoverState {
  path: SceneNode[];
  position: Vec2;
  localPosition: Vec2;
}

interface DragSession {
  node: SceneNode;
  pointerId: number;
  lastParentPosition: Vec2;
}

export interface CanvasContainer {
  canvas: HTMLCanvasElement;
  context: CanvasRenderingContext2D | null;
  root: SceneNode | null;
  frameHandle: number | null;
  presentationSize: [number, number];
  dpr: number;
  /**
   * True once the root owning this container has been unmounted. A disposed
   * container refuses to schedule frames, render, or attach listeners, so an
   * asynchronous renderer handshake that lands after unmount cannot resurrect
   * a dead scene.
   */
  disposed: boolean;
  /**
   * The frame buffer, reused across frames. Once a GPU renderer attaches, this
   * writes straight into WASM linear memory — see {@link setFrameBuffer}.
   */
  writer: BinaryWriter;
  /**
   * Repoints the writer at renderer-owned storage. Passing `null` returns it to
   * an ordinary JS buffer, which is where it starts and where it stays if the
   * GPU path never comes up.
   */
  setFrameBuffer(grow: GrowBuffer | null): void;
  onFrame?: (ops: Uint8Array) => void;
  softwareRendererActive: boolean;
  enableSoftwareRenderer(): void;
  hitRegions: HitRegion[];
  hitRegionMap: Map<SceneNode, HitRegion>;
  /**
   * Set after every frame, cleared the next time a pointer event needs to know
   * where things are. Hit regions used to be rebuilt on every frame — two full
   * traversals and four allocations per rect — even though an animation frame
   * changes nothing a pointer cares about until the pointer actually moves.
   */
  hitRegionsDirty: boolean;
  pointerCaptures: Map<number, SceneNode>;
  hoverStates: Map<number, HoverState>;
  dragSessions: Map<number, DragSession>;
  /**
   * Which containers currently have listeners/observers attached to a given
   * canvas. A canvas element outlives the root that mounted on it, so a root
   * that is unmounted and then replaced would otherwise leave the old handlers
   * firing against the old scene — ghost hovers, duplicated events and a
   * renderer nothing is watching. Remounting detaches the previous owner first.
   */
  detachListeners(): void;
  resizeObserver: ResizeObserver | null;
  resizeTarget: Element | null;
  appliedStyleKeys: Set<string>;
  /** Identity of the `Canvas` props last written to the DOM element. */
  appliedCanvasProps: CanvasProps | null;
  /** CSS pixel size last written to `canvas.style`. */
  appliedCssSize: [number, number];
  stats: FrameStatsCollector | null;
}

interface RenderState {
  opacity: number;
}

const warnedPaintKinds = new Set<string>();
const warnedNodeTypes = new Set<HostType>();
const pointerHandlerProps: readonly (keyof NodeProps)[] = [
  "onPointerDown",
  "onPointerMove",
  "onPointerUp",
  "onPointerEnter",
  "onPointerLeave",
  "onClick",
  "onWheel",
  "onDragStart",
  "onDragMove",
  "onDragEnd",
];

const WHEEL_POINTER_ID = -1;

interface ContainerOptions {
  onFrame?: (ops: Uint8Array) => void;
  softwareRenderer?: boolean;
  debug?: boolean;
}

/**
 * Detach hooks for the root currently mounted on each canvas. A canvas element
 * can outlive the root that first drew to it: the surface unmounts and a new
 * root mounts over the same element. Without this the previous container's
 * pointer listeners and ResizeObserver keep firing against a scene that no
 * longer exists, so a fresh mount inherits ghost hovers and stacked events.
 *
 * A WeakMap so the bookkeeping never keeps a canvas alive, and the value is the
 * teardown for whichever root owns it right now.
 */
const canvasOwners = new WeakMap<HTMLCanvasElement, CanvasContainer>();

export function createCanvasContainer(
  canvas: HTMLCanvasElement,
  options: ContainerOptions = {}
): CanvasContainer {
  // A canvas that already carries a previous root's listeners hands them back
  // before the new container takes over. This makes remounting idempotent even
  // when the caller forgot to call `unmount()`.
  const previousOwner = canvasOwners.get(canvas);
  if (previousOwner) {
    disposeCanvasContainer(previousOwner);
  }

  const shouldAttachContext = options.softwareRenderer ?? true;
  let context: CanvasRenderingContext2D | null = null;
  let softwareRendererActive = false;

  if (shouldAttachContext) {
    context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Failed to acquire 2D context for canvas");
    }
    softwareRendererActive = true;
  }

  const container: CanvasContainer = {
    canvas,
    context,
    root: null,
    frameHandle: null,
    presentationSize: [canvas.width, canvas.height],
    dpr: window.devicePixelRatio ?? 1,
    disposed: false,
    writer: new BinaryWriter(),
    setFrameBuffer: (grow) => {
      container.writer.setGrow(grow ?? growDetached());
    },
    onFrame: options.onFrame,
    softwareRendererActive,
    hitRegions: [],
    hitRegionMap: new Map(),
    hitRegionsDirty: true,
    pointerCaptures: new Map(),
    hoverStates: new Map(),
    dragSessions: new Map(),
    detachListeners: () => undefined,
    resizeObserver: null,
    resizeTarget: null,
    appliedStyleKeys: new Set(),
    appliedCanvasProps: null,
    appliedCssSize: [0, 0],
    stats: options.debug ? new FrameStatsCollector() : null,
    enableSoftwareRenderer: () => {
      if (container.disposed || container.softwareRendererActive) {
        return;
      }
      if (!container.context) {
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          console.warn(
            "[rvello] Unable to enable software renderer: failed to acquire 2D context"
          );
          return;
        }
        container.context = ctx;
      }
      container.softwareRendererActive = true;
    },
  };

  if (!canvas.style.touchAction) {
    canvas.style.touchAction = "none";
  }

  container.detachListeners = attachPointerListeners(container);
  canvasOwners.set(canvas, container);
  return container;
}

/**
 * Releases everything a container holds on the outside world: the animation
 * frame it scheduled, its pointer listeners, its ResizeObserver, and every
 * hover/capture/drag record. Called on `unmount()` and whenever another root
 * claims the same canvas, so no stale state survives a remount.
 */
export function disposeCanvasContainer(container: CanvasContainer): void {
  if (container.disposed) {
    return;
  }
  container.disposed = true;

  if (container.frameHandle !== null) {
    cancelAnimationFrame(container.frameHandle);
    container.frameHandle = null;
  }

  container.detachListeners();
  container.detachListeners = () => undefined;
  container.resizeObserver?.disconnect();
  container.resizeObserver = null;
  container.resizeTarget = null;

  // Leaving the node itself here would strand a whole scene behind a root that
  // was never rendered again. The reconciler clears `root` too, but doing it
  // in both places costs nothing and covers the "disposed before render" case.
  container.root = null;
  container.hitRegions = [];
  container.hitRegionMap.clear();

  const canvas = container.canvas;
  if (typeof canvas.releasePointerCapture === "function") {
    for (const pointerId of container.pointerCaptures.keys()) {
      try {
        canvas.releasePointerCapture(pointerId);
      } catch {
        // ignore release errors
      }
    }
  }
  container.pointerCaptures.clear();
  container.hoverStates.clear();

  // Clear the drag flags off the nodes themselves, not just the sessions. A
  // node that was mid-drag when the root went away would otherwise keep
  // `draggingPointerId` set forever — a remounted node with the same handle
  // would then believe a drag nobody started is already in flight.
  for (const session of container.dragSessions.values()) {
    if (session.node.draggingPointerId === session.pointerId) {
      session.node.draggingPointerId = null;
      session.node.dragOffset = [0, 0];
    }
  }
  container.dragSessions.clear();

  if (canvasOwners.get(canvas) === container) {
    canvasOwners.delete(canvas);
  }
}

export function scheduleRender(container: CanvasContainer): void {
  if (container.disposed || container.frameHandle !== null) {
    return;
  }

  container.frameHandle = requestAnimationFrame(() => {
    container.frameHandle = null;
    renderContainer(container);
  });
}

/**
 * Reconciles hover and drag bookkeeping against the live scene after a commit.
 *
 * A commit can flip `visible` or `listening` without touching geometry, so the
 * regions may still describe nodes that are now hidden. The regions are rebuilt
 * lazily, but the interaction state — which node a pointer is hovering, which
 * drag is in flight — has to be re-examined now: a hidden node's hover must not
 * linger into a remount, and a drag whose node disappeared must be ended so the
 * node does not stay pinned as "dragging" for the rest of its life.
 *
 * No leave/end events are dispatched here. A node that is no longer on screen
 * is not the thing the pointer is talking to, and firing into it is exactly the
 * ghost interaction this guards against; the state is simply dropped.
 */
export function reconcileInteractionState(container: CanvasContainer): void {
  if (container.disposed) {
    return;
  }

  for (const session of container.dragSessions.values()) {
    if (!isNodeHittable(session.node)) {
      const node = session.node;
      container.dragSessions.delete(session.pointerId);
      if (node.draggingPointerId === session.pointerId) {
        node.draggingPointerId = null;
        // The node left the scene mid-drag; leaving its offset behind would
        // draw it displaced if it comes back, and leaving the pointer capture
        // behind would keep feeding it events it is no longer eligible for.
        node.dragOffset = [0, 0];
      }
      if (container.pointerCaptures.get(session.pointerId) === node) {
        container.pointerCaptures.delete(session.pointerId);
        if (typeof container.canvas.releasePointerCapture === "function") {
          try {
            container.canvas.releasePointerCapture(session.pointerId);
          } catch {
            // ignore release errors
          }
        }
      }
    }
  }

  for (const [pointerId, state] of container.hoverStates) {
    const nextPath = compactHoverPath(state.path);
    if (nextPath.length === 0) {
      container.hoverStates.delete(pointerId);
    } else if (nextPath.length !== state.path.length) {
      container.hoverStates.set(pointerId, { ...state, path: nextPath });
    }
  }
}

export function setRootNode(
  container: CanvasContainer,
  node: SceneNode | null
): void {
  if (container.root && container.root !== node) {
    container.root.parent = null;
  }
  container.root = node;
  if (node) {
    node.parent = null;
  }
  // The scene graph a pointer would hit-test just changed wholesale. Regions
  // from the previous root describe shapes that are no longer on screen, so
  // invalidate rather than waiting for a frame to mark them dirty.
  container.hitRegionsDirty = true;
  scheduleRender(container);
}

let warnedNonTextChild = false;

function extractTextChildren(children: unknown): {
  text?: string;
  hasNonText: boolean;
} {
  let text = "";
  let hasText = false;
  let hasNonText = false;

  const visit = (value: unknown) => {
    if (value === null || value === undefined || typeof value === "boolean") {
      return;
    }
    if (typeof value === "string" || typeof value === "number") {
      text += String(value);
      hasText = true;
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    hasNonText = true;
  };

  visit(children);

  return {
    text: hasText ? text : undefined,
    hasNonText,
  };
}

export function sanitizeProps<T extends HostType>(
  type: T,
  rawProps: HostPropsMap[T]
): HostPropsMap[T] {
  if (!rawProps || typeof rawProps !== "object") {
    return rawProps;
  }

  const { children: _children, ...rest } = rawProps as HostPropsMap[T] & {
    children?: unknown;
  };
  if (type === "Text") {
    const { text, hasNonText } = extractTextChildren(_children);
    if (hasNonText && !warnedNonTextChild) {
      warnedNonTextChild = true;
      console.warn(
        "[rvello] Text children must be strings or numbers; non-text children are ignored."
      );
    }
    if (text !== undefined) {
      return { ...rest, text } as unknown as HostPropsMap[T];
    }
  }
  return rest as HostPropsMap[T];
}

function resolveStrictMode(props?: NodeProps): boolean {
  return props?._useStrictMode ?? strictModeEnabled;
}

function getNodeLocalTransform(node: SceneNode): Mat3 {
  return (
    resolveNodeTransform(node.props as NodeProps, node.dragOffset) ??
    IDENTITY_MATRIX
  );
}

function getNodeWorldTransform(node: SceneNode | null): Mat3 {
  if (!node) {
    return IDENTITY_MATRIX;
  }
  const chain: SceneNode[] = [];
  let current: SceneNode | null = node;
  while (current) {
    chain.push(current);
    current = current.parent;
  }
  let transform = IDENTITY_MATRIX;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const currentNode = chain[i];
    if (!currentNode) {
      continue;
    }
    transform = multiplyTransforms(
      transform,
      getNodeLocalTransform(currentNode)
    );
  }
  return transform;
}

function getNodeLocalBounds(
  node: SceneNode
): { origin: Vec2; size: Vec2 } | null {
  switch (node.type) {
    case "Rect": {
      const rectNode = node as SceneNode<"Rect">;
      return {
        origin: resolveRectOrigin(rectNode.props),
        size: resolveRectSize(rectNode.props),
      };
    }
    case "Image": {
      const imageNode = node as SceneNode<"Image">;
      return {
        origin: resolveImageOrigin(imageNode.props),
        size: resolveImageSize(imageNode.props),
      };
    }
    case "Text": {
      return null;
    }
    default:
      return null;
  }
}

function getNodeWorldBounds(
  node: SceneNode
): { origin: Vec2; size: Vec2 } | null {
  const local = getNodeLocalBounds(node);
  if (!local) {
    return null;
  }
  const transform = getNodeWorldTransform(node);
  const [x, y] = local.origin;
  const [w, h] = local.size;
  const corners: Vec2[] = [
    [x, y],
    [x + w, y],
    [x + w, y + h],
    [x, y + h],
  ];
  const transformed = corners.map((corner) =>
    transformPoint(transform, corner)
  );
  const first = transformed[0];
  if (!first) {
    return null;
  }
  let minX = first[0];
  let minY = first[1];
  let maxX = minX;
  let maxY = minY;
  for (const [tx, ty] of transformed) {
    minX = Math.min(minX, tx);
    minY = Math.min(minY, ty);
    maxX = Math.max(maxX, tx);
    maxY = Math.max(maxY, ty);
  }
  return { origin: [minX, minY], size: [maxX - minX, maxY - minY] };
}

function getNodeLocalPosition(node: SceneNode, position: Vec2): Vec2 | null {
  const worldTransform = getNodeWorldTransform(node);
  const inverse = invertTransform(worldTransform);
  if (!inverse) {
    return null;
  }
  return transformPoint(inverse, position) as Vec2;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: keep sizing logic in one place
function resolveCanvasSize(
  container: CanvasContainer,
  props: CanvasProps
): { width: number; height: number } {
  let width = typeof props.width === "number" ? props.width : undefined;
  let height = typeof props.height === "number" ? props.height : undefined;

  const autoSize = props.autoSize === true;
  if (autoSize || width === undefined || height === undefined) {
    const parent = container.canvas.parentElement;
    if (parent) {
      const rect = parent.getBoundingClientRect();
      if (autoSize || width === undefined) {
        width = rect.width;
      }
      if (autoSize || height === undefined) {
        height = rect.height;
      }
      ensureResizeObserver(container, parent);
    } else {
      const rect = container.canvas.getBoundingClientRect();
      if (autoSize || width === undefined) {
        width = rect.width;
      }
      if (autoSize || height === undefined) {
        height = rect.height;
      }
    }
  }

  if (!width || width <= 0) {
    width = container.presentationSize[0] || container.canvas.clientWidth || 1;
  }
  if (!height || height <= 0) {
    height =
      container.presentationSize[1] || container.canvas.clientHeight || 1;
  }

  return { width, height };
}

function ensureResizeObserver(
  container: CanvasContainer,
  target: Element
): void {
  if (typeof ResizeObserver === "undefined") {
    return;
  }
  if (container.resizeObserver && container.resizeTarget === target) {
    return;
  }
  container.resizeObserver?.disconnect();
  container.resizeObserver = new ResizeObserver(([entry]) => {
    // ResizeObserver fires on observe and on any layout pass that touches the
    // box, including ones that leave the size alone. Redrawing for those is a
    // whole wasted frame — encode, upload and rasterise — for an identical
    // picture.
    const box = entry?.contentRect;
    const size = container.appliedCssSize;
    if (box && box.width === size[0] && box.height === size[1]) {
      return;
    }
    scheduleRender(container);
  });
  container.resizeObserver.observe(target);
  container.resizeTarget = target;
}

function applyCanvasAttributes(
  container: CanvasContainer,
  props: CanvasProps
): void {
  const { canvas } = container;
  canvas.className = props.className ?? "";

  if (props.role) {
    canvas.setAttribute("role", props.role);
  } else {
    canvas.removeAttribute("role");
  }

  if (props.title !== undefined) {
    canvas.title = props.title;
  } else {
    canvas.removeAttribute("title");
  }

  if (props.ariaLabel !== undefined) {
    canvas.setAttribute("aria-label", props.ariaLabel);
  } else {
    canvas.removeAttribute("aria-label");
  }

  if (props.tabIndex !== undefined) {
    canvas.tabIndex = props.tabIndex;
  } else {
    canvas.removeAttribute("tabindex");
  }

  applyCanvasStyle(container, props.style);
}

function applyCanvasStyle(
  container: CanvasContainer,
  style?: CanvasProps["style"]
): void {
  const { canvas, appliedStyleKeys } = container;
  const nextStyle = style ?? {};
  const nextKeys = new Set(Object.keys(nextStyle));
  const styleRecord = canvas.style as unknown as Record<string, string>;

  for (const key of appliedStyleKeys) {
    if (!nextKeys.has(key)) {
      styleRecord[key] = "";
    }
  }

  for (const [key, value] of Object.entries(nextStyle)) {
    if (value === undefined || value === null) {
      styleRecord[key] = "";
    } else {
      styleRecord[key] = String(value);
    }
  }

  container.appliedStyleKeys = nextKeys;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: render flow is clearer inline
function renderContainer(container: CanvasContainer): void {
  const { canvas, context: ctx } = container;
  const root = container.root;

  const drawSoftware = Boolean(ctx && container.softwareRendererActive);

  if (drawSoftware && ctx) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  if (!root || root.type !== "Canvas") {
    if (drawSoftware && ctx) {
      ctx.restore();
    }
    container.hitRegions = [];
    container.hitRegionMap.clear();
    container.hitRegionsDirty = false;
    return;
  }

  const canvasNode = root as SceneNode<"Canvas">;
  const props = canvasNode.props;
  const { width, height } = resolveCanvasSize(container, props);
  const targetDpr = props.devicePixelRatio ?? window.devicePixelRatio ?? 1;
  const dpr = Number.isFinite(targetDpr) && targetDpr > 0 ? targetDpr : 1;
  const deviceWidth = Math.max(1, Math.round(width * dpr));
  const deviceHeight = Math.max(1, Math.round(height * dpr));

  // Attributes and inline styles only change on a React commit, which always
  // hands over a new props object. On an animation frame the object is the one
  // we already wrote, so there is nothing to do — and doing it anyway meant
  // rewriting `className`, four attributes and a fresh `Set` sixty times a
  // second for no change.
  if (container.appliedCanvasProps !== props) {
    applyCanvasAttributes(container, props);
    container.appliedCanvasProps = props;
  }

  if (canvas.width !== deviceWidth || canvas.height !== deviceHeight) {
    canvas.width = deviceWidth;
    canvas.height = deviceHeight;
  }

  const cssSize = container.appliedCssSize;
  if (cssSize[0] !== width || cssSize[1] !== height) {
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    cssSize[0] = width;
    cssSize[1] = height;
  }

  if (drawSoftware && ctx) {
    ctx.scale(dpr, dpr);
    ctx.imageSmoothingEnabled = props.antialiasing !== "none";

    if (props.backgroundColor) {
      const fillStyle = colorToCss(props.backgroundColor);
      if (fillStyle) {
        ctx.fillStyle = fillStyle;
        ctx.fillRect(0, 0, width, height);
      }
    }
  }

  const initialState: RenderState = { opacity: 1 };
  if (drawSoftware && ctx) {
    for (const child of canvasNode.children) {
      renderNode(ctx, child, initialState);
    }

    ctx.restore();
  }
  container.presentationSize[0] = width;
  container.presentationSize[1] = height;
  container.dpr = dpr;

  // Deferred rather than done here: nothing reads hit regions until a pointer
  // event arrives, and most frames are animation, not interaction.
  container.hitRegionsDirty = true;

  if (container.onFrame) {
    const stats = container.stats;
    const encodeStart = stats ? performance.now() : 0;
    const encoded = encodeFrame(container);
    const submitStart = stats ? performance.now() : 0;
    if (encoded) {
      container.onFrame(encoded);
    }
    if (stats) {
      stats.record(
        submitStart - encodeStart,
        performance.now() - submitStart,
        encoded?.byteLength ?? 0,
        getLastFrameOpCount()
      );
    }
  }
}

/**
 * Brings hit regions up to date if a frame has been drawn since they were last
 * built. Called from the pointer entry points rather than from the render loop.
 */
function ensureHitRegions(container: CanvasContainer): void {
  if (!container.hitRegionsDirty) {
    return;
  }
  container.hitRegionsDirty = false;
  const root = container.root;
  if (root && root.type === "Canvas") {
    updateHitRegions(container, root as SceneNode<"Canvas">);
  } else {
    container.hitRegions = [];
    container.hitRegionMap.clear();
  }
}

function updateHitRegions(
  container: CanvasContainer,
  root: SceneNode<"Canvas">
): void {
  if (!(root && sceneHasPointerHandlers(root))) {
    container.hitRegions = [];
    container.hitRegionMap.clear();
    return;
  }

  const regions: HitRegion[] = [];
  const regionMap = new Map<SceneNode, HitRegion>();
  const initialTransform = IDENTITY_MATRIX;

  for (const child of root.children) {
    collectHitRegionsForNode(child, initialTransform, regions, regionMap);
  }

  container.hitRegions = regions;
  container.hitRegionMap = regionMap;
}

function collectHitRegionsForNode(
  node: SceneNode,
  parentTransform: Mat3,
  regions: HitRegion[],
  regionMap: Map<SceneNode, HitRegion>
): void {
  if (!isNodeListening(node.props as NodeProps)) {
    return;
  }
  if ((node.props as { visible?: boolean }).visible === false) {
    return;
  }

  switch (node.type) {
    case "Group": {
      const groupNode = node as SceneNode<"Group">;
      const nextTransform = multiplyTransforms(
        parentTransform,
        resolveNodeTransform(groupNode.props, groupNode.dragOffset)
      );
      for (const child of groupNode.children) {
        collectHitRegionsForNode(child, nextTransform, regions, regionMap);
      }
      break;
    }
    case "Rect": {
      const rectNode = node as SceneNode<"Rect">;
      const localTransform = resolveNodeTransform(
        rectNode.props,
        rectNode.dragOffset
      );
      const worldTransform = multiplyTransforms(
        parentTransform,
        localTransform
      );
      const origin = resolveRectOrigin(rectNode.props);
      const size = resolveRectSize(rectNode.props);
      const [slopX, slopY] = resolveHitSlop(rectNode.props.hitSlop);
      const paddedOrigin: Vec2 = [origin[0] - slopX, origin[1] - slopY];
      const paddedSize: Vec2 = [size[0] + slopX * 2, size[1] + slopY * 2];
      const radius = resolveCornerRadius(
        rectNode.props.radius,
        paddedSize[0],
        paddedSize[1]
      );
      const region: HitRegion = {
        kind: "Rect",
        node: rectNode,
        transform: worldTransform,
        origin: paddedOrigin,
        size: paddedSize,
        radius,
      };
      regions.push(region);
      regionMap.set(rectNode, region);
      break;
    }
    default: {
      const nextTransform = multiplyTransforms(
        parentTransform,
        resolveNodeTransform(node.props as NodeProps, node.dragOffset)
      );
      for (const child of node.children) {
        collectHitRegionsForNode(child, nextTransform, regions, regionMap);
      }
      break;
    }
  }
}

function sceneHasPointerHandlers(node: SceneNode): boolean {
  if (!isNodeListening(node.props as NodeProps)) {
    return false;
  }
  // A subtree under an invisible node never draws, so it cannot receive a
  // pointer either; descending into it would only manufacture dead regions.
  if ((node.props as { visible?: boolean }).visible === false) {
    return false;
  }
  if (nodeHasPointerHandler(node.props as HostProps)) {
    return true;
  }
  for (const child of node.children) {
    if (sceneHasPointerHandlers(child)) {
      return true;
    }
  }
  return false;
}

function nodeHasPointerHandler(props: HostProps): boolean {
  if (!isNodeListening(props as NodeProps)) {
    return false;
  }
  if ((props as NodeProps).draggable) {
    return true;
  }
  const record = props as Partial<Record<keyof NodeProps, unknown>>;
  for (const key of pointerHandlerProps) {
    if (typeof record[key] === "function") {
      return true;
    }
  }
  return false;
}

function isNodeListening(props: NodeProps): boolean {
  return props.listening !== false;
}

/**
 * Whether a node can receive pointer events right now.
 *
 * A region is built once, but `visible` or `listening` can be flipped on a
 * later commit without any geometry changing; `collectHitRegionsForNode`
 * already skips such nodes when the regions are rebuilt, but the pointer can
 * arrive against regions built before the flip. The authoritative check has to
 * happen at dispatch time, off the node's live props — otherwise a node toggled
 * invisible still swallows clicks until something else dirties the regions.
 *
 * Ancestors matter too: a node inside a `visible={false}` group is not drawn,
 * so it is not hittable even though its own props say visible.
 */
function isNodeHittable(node: SceneNode | null): boolean {
  let current: SceneNode | null = node;
  while (current) {
    if (current.type === "Canvas") {
      return true;
    }
    if (!isNodeListening(current.props as NodeProps)) {
      return false;
    }
    if ((current.props as { visible?: boolean }).visible === false) {
      return false;
    }
    current = current.parent;
  }
  return false;
}

type PointerEventType =
  | "pointerdown"
  | "pointermove"
  | "pointerup"
  | "pointercancel"
  | "click"
  | "pointerenter"
  | "pointerleave"
  | "wheel";
type PointerLikeEvent = PointerEvent | MouseEvent | WheelEvent;

type DragEventType = "dragstart" | "dragmove" | "dragend";

const domEventToHandler: Record<PointerEventType, keyof NodeProps | null> = {
  pointerdown: "onPointerDown",
  pointermove: "onPointerMove",
  pointerup: "onPointerUp",
  pointercancel: "onPointerUp",
  click: "onClick",
  pointerenter: null,
  pointerleave: null,
  wheel: "onWheel",
};

const dragEventToHandler: Record<DragEventType, keyof NodeProps> = {
  dragstart: "onDragStart",
  dragmove: "onDragMove",
  dragend: "onDragEnd",
};

function attachPointerListeners(container: CanvasContainer): () => void {
  const canvas = container.canvas;
  const handleDown = (event: PointerEvent) =>
    handlePointerEvent(container, event, "pointerdown");
  const handleMove = (event: PointerEvent) =>
    handlePointerEvent(container, event, "pointermove");
  const handleUp = (event: PointerEvent) =>
    handlePointerEvent(container, event, "pointerup");
  const handleCancel = (event: PointerEvent) =>
    handlePointerEvent(container, event, "pointercancel");
  const clickHandler = (event: MouseEvent) =>
    handlePointerEvent(container, event, "click");
  const leaveHandler = (event: PointerEvent) => {
    clearHoverPath(container, event.pointerId ?? 0, event);
  };
  const wheelHandler = (event: WheelEvent) =>
    handleWheelEvent(container, event);

  const options: AddEventListenerOptions = { passive: false };
  canvas.addEventListener("pointerdown", handleDown, options);
  canvas.addEventListener("pointermove", handleMove, options);
  canvas.addEventListener("pointerup", handleUp, options);
  canvas.addEventListener("pointercancel", handleCancel, options);
  canvas.addEventListener("pointerleave", leaveHandler, options);
  canvas.addEventListener("click", clickHandler, options);
  canvas.addEventListener("wheel", wheelHandler, options);

  return () => {
    canvas.removeEventListener("pointerdown", handleDown, options);
    canvas.removeEventListener("pointermove", handleMove, options);
    canvas.removeEventListener("pointerup", handleUp, options);
    canvas.removeEventListener("pointercancel", handleCancel, options);
    canvas.removeEventListener("pointerleave", leaveHandler, options);
    canvas.removeEventListener("click", clickHandler, options);
    canvas.removeEventListener("wheel", wheelHandler, options);
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: pointer routing is intentionally inline
function handlePointerEvent(
  container: CanvasContainer,
  nativeEvent: PointerLikeEvent,
  domType: PointerEventType
): void {
  const handlerKey = domEventToHandler[domType];
  if (!(handlerKey && container.root)) {
    return;
  }

  ensureHitRegions(container);

  const pointerId = "pointerId" in nativeEvent ? nativeEvent.pointerId : 0;
  const position = getPointerPosition(container, nativeEvent);
  const isRelease = domType === "pointerup" || domType === "pointercancel";

  const activeDrag = container.dragSessions.get(pointerId);
  if (activeDrag && domType === "pointermove") {
    updateDragSession(container, activeDrag, nativeEvent, position);
  }

  const capturedNode = container.pointerCaptures.get(pointerId) ?? null;
  let liveCapture =
    capturedNode && isNodeHittable(capturedNode) ? capturedNode : null;
  if (capturedNode && !liveCapture) {
    // The captured node was hidden or had `listening` turned off mid-gesture.
    // Drop the capture so subsequent moves fall through to whatever the
    // pointer is actually over, instead of continuing to feed a node that is no
    // longer on screen.
    container.pointerCaptures.delete(pointerId);
  }

  // Resolve the node under the pointer. A live capture wins even when the
  // pointer has left the node's bounds — that is what pointer capture means —
  // but a captured node that stopped being hittable is treated as absent so the
  // hit test can find whatever is beneath it.
  let targetRegion: HitRegion | null = null;
  let localPoint: Vec2 | null = null;

  if (liveCapture) {
    const region = container.hitRegionMap.get(liveCapture);
    if (region) {
      targetRegion = region;
      localPoint = getLocalPointForRegion(region, position, true);
    }
  }

  if (!targetRegion) {
    const hit = findHittableRegionAtPoint(container, position);
    if (hit) {
      targetRegion = hit.region;
      localPoint = hit.localPoint;
    }
  }
  if (targetRegion) {
    const targetNode = targetRegion.node;
    let localPosition = (localPoint ?? position) as Vec2;
    if (targetNode.draggingPointerId !== null) {
      localPosition =
        getNodeLocalPosition(targetNode, position) ?? localPosition;
    }
    if (domType === "pointermove" || domType === "pointerdown") {
      updateHoverPath(
        container,
        pointerId,
        targetNode,
        nativeEvent,
        position,
        localPosition
      );
    }
    const state = createPointerEventState({
      container,
      nativeEvent,
      pointerId,
      domType,
      position,
      localPosition,
      target: targetNode,
    });
    bubblePointerEvent(targetNode, handlerKey, state);

    if (domType === "pointerdown") {
      beginDragSession(
        container,
        targetNode,
        nativeEvent,
        position,
        localPosition,
        pointerId
      );
    }
  } else if (domType === "pointermove") {
    updateHoverPath(
      container,
      pointerId,
      null,
      nativeEvent,
      position,
      position
    );
  }

  // A release or cancel ends the gesture for this pointer no matter what the
  // hit test found: a pointer-up that lands outside every shape still belongs
  // to the drag it started, and leaving the session behind would wedge the node
  // in a "dragging" state and strand a capture. This runs after the bubbling
  // pass so the node's own pointerup handler sees the event before dragend.
  if (isRelease) {
    const drag = container.dragSessions.get(pointerId);
    if (drag) {
      endDragSession(
        container,
        drag,
        nativeEvent,
        position,
        domType === "pointercancel"
      );
    }
    releasePointerCaptureFor(container, pointerId);
  }

  if (domType === "pointercancel") {
    clearHoverPath(container, pointerId, nativeEvent);
  }

  // Reconcile drag sessions this event orphaned. `updateDragSession` ends a
  // drag whose node became undraggable, but a node hidden between events can
  // leave a session in the map with nothing left to end it. Pruning here keeps
  // the map from accumulating an entry per abandoned gesture.
  pruneOrphanedDragSessions(container, nativeEvent, position);
}

/**
 * Releases the pointer capture owed to a given pointer, and the browser-level
 * capture along with it. Safe to call when nothing was captured.
 */
function releasePointerCaptureFor(
  container: CanvasContainer,
  pointerId: number
): void {
  const captured = container.pointerCaptures.get(pointerId);
  if (!captured) {
    return;
  }
  container.pointerCaptures.delete(pointerId);
  if (typeof container.canvas.releasePointerCapture === "function") {
    try {
      container.canvas.releasePointerCapture(pointerId);
    } catch {
      // ignore release errors
    }
  }
}

function pruneOrphanedDragSessions(
  container: CanvasContainer,
  nativeEvent: PointerLikeEvent,
  position: Vec2
): void {
  if (container.dragSessions.size === 0) {
    return;
  }
  for (const session of container.dragSessions.values()) {
    if (!isNodeHittable(session.node)) {
      endDragSession(container, session, nativeEvent, position, true);
    }
  }
}

function handleWheelEvent(
  container: CanvasContainer,
  nativeEvent: WheelEvent
): void {
  if (!container.root) {
    return;
  }
  ensureHitRegions(container);
  const position = getPointerPosition(container, nativeEvent);
  const hit = findHittableRegionAtPoint(container, position);
  if (!hit) {
    return;
  }
  const targetNode = hit.region.node;
  const localPosition = hit.localPoint;
  const delta = [nativeEvent.deltaX, nativeEvent.deltaY] as Vec2;
  const state = createPointerEventState({
    container,
    nativeEvent,
    pointerId: WHEEL_POINTER_ID,
    domType: "wheel",
    position,
    localPosition,
    target: targetNode,
    delta,
  });
  bubblePointerEvent(targetNode, "onWheel", state);
}

function beginDragSession(
  container: CanvasContainer,
  targetNode: SceneNode,
  nativeEvent: PointerLikeEvent,
  position: Vec2,
  localPosition: Vec2,
  pointerId: number
): void {
  const targetProps = targetNode.props as NodeProps;
  if (!(targetProps.draggable && isNodeHittable(targetNode))) {
    return;
  }
  if (targetNode.draggingPointerId !== null) {
    return;
  }

  if (resolveStrictMode(targetProps)) {
    targetNode.dragOffset = [0, 0];
  }

  const parentPosition = getParentLocalPosition(targetNode, position);
  const session: DragSession = {
    node: targetNode,
    pointerId,
    lastParentPosition: parentPosition,
  };
  container.dragSessions.set(pointerId, session);
  targetNode.draggingPointerId = pointerId;

  container.pointerCaptures.set(pointerId, targetNode);
  if (
    nativeEvent instanceof PointerEvent &&
    typeof container.canvas.setPointerCapture === "function"
  ) {
    try {
      container.canvas.setPointerCapture(pointerId);
    } catch {
      // ignore capture errors
    }
  }

  const resolvedLocal =
    getNodeLocalPosition(targetNode, position) ?? localPosition;
  const state = createDragEventState({
    container,
    nativeEvent,
    pointerId,
    eventType: "dragstart",
    position,
    localPosition: resolvedLocal,
    target: targetNode,
    delta: [0, 0],
  });
  bubbleDragEvent(targetNode, dragEventToHandler.dragstart, state);
  scheduleRender(container);
}

function updateDragSession(
  container: CanvasContainer,
  session: DragSession,
  nativeEvent: PointerLikeEvent,
  position: Vec2
): void {
  const node = session.node;
  const nodeProps = node.props as NodeProps;
  if (!(nodeProps.draggable && isNodeHittable(node))) {
    endDragSession(container, session, nativeEvent, position, true);
    return;
  }

  const parentPosition = getParentLocalPosition(node, position);
  const delta: Vec2 = [
    parentPosition[0] - session.lastParentPosition[0],
    parentPosition[1] - session.lastParentPosition[1],
  ];

  if (delta[0] === 0 && delta[1] === 0) {
    return;
  }

  node.dragOffset = [
    node.dragOffset[0] + delta[0],
    node.dragOffset[1] + delta[1],
  ];
  session.lastParentPosition = parentPosition;

  const resolvedLocal = getNodeLocalPosition(node, position) ?? position;
  const state = createDragEventState({
    container,
    nativeEvent,
    pointerId: session.pointerId,
    eventType: "dragmove",
    position,
    localPosition: resolvedLocal,
    target: node,
    delta,
  });
  bubbleDragEvent(node, dragEventToHandler.dragmove, state);
  scheduleRender(container);
}

function endDragSession(
  container: CanvasContainer,
  session: DragSession,
  nativeEvent: PointerLikeEvent,
  position: Vec2,
  cancelled: boolean,
  releaseCapture = true
): void {
  const node = session.node;
  container.dragSessions.delete(session.pointerId);
  if (node.draggingPointerId === session.pointerId) {
    node.draggingPointerId = null;
  }

  const resolvedLocal = getNodeLocalPosition(node, position) ?? position;
  const state = createDragEventState({
    container,
    nativeEvent,
    pointerId: session.pointerId,
    eventType: "dragend",
    position,
    localPosition: resolvedLocal,
    target: node,
    delta: [0, 0],
  });
  bubbleDragEvent(node, dragEventToHandler.dragend, state);

  if (cancelled || resolveStrictMode(node.props as NodeProps)) {
    node.dragOffset = [0, 0];
  }
  // A drag started with a capture, so ending it owes the browser a release.
  // The capture map may already have lost the entry (the captured node stopped
  // being hittable and was pruned), so release by id rather than by owner.
  if (releaseCapture) {
    container.pointerCaptures.delete(session.pointerId);
    if (typeof container.canvas.releasePointerCapture === "function") {
      try {
        container.canvas.releasePointerCapture(session.pointerId);
      } catch {
        // ignore release errors
      }
    }
  }
  scheduleRender(container);
}

function getParentLocalPosition(node: SceneNode, position: Vec2): Vec2 {
  const parentTransform = getNodeWorldTransform(node.parent);
  const inverse = invertTransform(parentTransform);
  if (!inverse) {
    return position;
  }
  return transformPoint(inverse, position) as Vec2;
}

interface DragEventState {
  event: CanvasDragEvent;
  isPropagationStopped(): boolean;
  setCurrentTarget(node: SceneNode | null): void;
}

function createDragEventState(params: {
  container: CanvasContainer;
  nativeEvent: PointerLikeEvent;
  pointerId: number;
  eventType: DragEventType;
  position: Vec2;
  localPosition: Vec2;
  target: SceneNode;
  delta: Vec2;
}): DragEventState {
  const {
    container,
    nativeEvent,
    pointerId,
    eventType,
    position,
    localPosition,
    target,
    delta,
  } = params;
  let propagationStopped = false;
  let currentTarget: SceneNode | null = target;

  const event: CanvasDragEvent = {
    type: eventType,
    timestamp: nativeEvent.timeStamp,
    pointerId,
    devicePixelRatio: container.dpr,
    position,
    localPosition,
    buttons: "buttons" in nativeEvent ? nativeEvent.buttons : 0,
    modifiers: {
      alt: Boolean(nativeEvent.altKey),
      ctrl: Boolean(nativeEvent.ctrlKey),
      meta: Boolean(nativeEvent.metaKey),
      shift: Boolean(nativeEvent.shiftKey),
    },
    target: target.handle,
    delta,
    stopPropagation() {
      propagationStopped = true;
    },
    preventDefault() {
      if (typeof nativeEvent.preventDefault === "function") {
        nativeEvent.preventDefault();
      }
    },
    capturePointer(id: number) {
      if (!(nativeEvent instanceof PointerEvent)) {
        return;
      }
      const owner = currentTarget ?? target;
      container.pointerCaptures.set(id, owner);
      if (typeof container.canvas.setPointerCapture === "function") {
        try {
          container.canvas.setPointerCapture(id);
        } catch {
          // ignore capture errors
        }
      }
    },
    releasePointerCapture(id: number) {
      if (!(nativeEvent instanceof PointerEvent)) {
        return;
      }
      const owner = currentTarget ?? target;
      const captured = container.pointerCaptures.get(id);
      if (captured && captured === owner) {
        container.pointerCaptures.delete(id);
      }
      if (typeof container.canvas.releasePointerCapture === "function") {
        try {
          container.canvas.releasePointerCapture(id);
        } catch {
          // ignore release errors
        }
      }
    },
  };

  return {
    event,
    isPropagationStopped: () => propagationStopped,
    setCurrentTarget(node: SceneNode | null) {
      currentTarget = node;
    },
  };
}

function bubbleDragEvent(
  target: SceneNode,
  handlerKey: keyof NodeProps,
  state: DragEventState
): void {
  // A drag belongs to the node it started on. If that node was hidden or had
  // `listening` turned off mid-gesture, its handlers stop receiving events even
  // though the session is still in the map waiting to be ended.
  if (!isNodeHittable(target)) {
    return;
  }
  let current: SceneNode | null = target;
  while (current) {
    const handler = (
      current.props as Partial<Record<keyof NodeProps, unknown>>
    )[handlerKey];
    if (typeof handler === "function") {
      state.setCurrentTarget(current);
      (handler as (event: CanvasDragEvent) => void)(state.event);
    }
    if (state.isPropagationStopped()) {
      break;
    }
    current = current.parent;
  }
  state.setCurrentTarget(null);
}

interface PointerEventState {
  event: CanvasPointerEvent;
  isPropagationStopped(): boolean;
  setCurrentTarget(node: SceneNode | null): void;
}

function createPointerEventState(params: {
  container: CanvasContainer;
  nativeEvent: PointerLikeEvent;
  pointerId: number;
  domType: PointerEventType;
  position: Vec2;
  localPosition: Vec2;
  target: SceneNode;
  delta?: Vec2;
}): PointerEventState {
  const {
    container,
    nativeEvent,
    pointerId,
    domType,
    position,
    localPosition,
    target,
    delta,
  } = params;
  let propagationStopped = false;
  let currentTarget: SceneNode | null = target;

  const eventType: CanvasPointerEvent["type"] =
    domType === "pointercancel" ? "pointerup" : domType;

  const event: CanvasPointerEvent = {
    type: eventType,
    timestamp: nativeEvent.timeStamp,
    pointerId,
    devicePixelRatio: container.dpr,
    position,
    localPosition,
    buttons: "buttons" in nativeEvent ? nativeEvent.buttons : 0,
    modifiers: {
      alt: Boolean(nativeEvent.altKey),
      ctrl: Boolean(nativeEvent.ctrlKey),
      meta: Boolean(nativeEvent.metaKey),
      shift: Boolean(nativeEvent.shiftKey),
    },
    target: target.handle,
    delta: delta ?? ([0, 0] as Vec2),
    stopPropagation() {
      propagationStopped = true;
    },
    preventDefault() {
      if (typeof nativeEvent.preventDefault === "function") {
        nativeEvent.preventDefault();
      }
    },
    capturePointer(id: number) {
      if (!(nativeEvent instanceof PointerEvent)) {
        return;
      }
      const owner = currentTarget ?? target;
      container.pointerCaptures.set(id, owner);
      if (typeof container.canvas.setPointerCapture === "function") {
        try {
          container.canvas.setPointerCapture(id);
        } catch {
          // ignore capture errors
        }
      }
    },
    releasePointerCapture(id: number) {
      if (!(nativeEvent instanceof PointerEvent)) {
        return;
      }
      const owner = currentTarget ?? target;
      const captured = container.pointerCaptures.get(id);
      if (captured && captured === owner) {
        container.pointerCaptures.delete(id);
      }
      if (typeof container.canvas.releasePointerCapture === "function") {
        try {
          container.canvas.releasePointerCapture(id);
        } catch {
          // ignore release errors
        }
      }
    },
  };

  return {
    event,
    isPropagationStopped: () => propagationStopped,
    setCurrentTarget(node: SceneNode | null) {
      currentTarget = node;
    },
  };
}

function bubblePointerEvent(
  target: SceneNode,
  handlerKey: keyof NodeProps,
  state: PointerEventState
): void {
  let current: SceneNode | null = target;
  while (current) {
    const handler = (
      current.props as Partial<Record<keyof NodeProps, unknown>>
    )[handlerKey];
    if (typeof handler === "function") {
      state.setCurrentTarget(current);
      (handler as (event: CanvasPointerEvent) => void)(state.event);
    }
    if (state.isPropagationStopped()) {
      break;
    }
    current = current.parent;
  }
  state.setCurrentTarget(null);
}

function updateHoverPath(
  container: CanvasContainer,
  pointerId: number,
  target: SceneNode | null,
  nativeEvent: PointerLikeEvent,
  position: Vec2,
  localPosition: Vec2
): void {
  const previous = container.hoverStates.get(pointerId);
  const prevPath = previous?.path ?? [];
  const nextPath = compactHoverPath(buildNodePath(target));
  const leavePosition = previous?.position ?? position;
  const leaveLocal = previous?.localPosition ?? localPosition;

  let shared = 0;
  while (
    shared < prevPath.length &&
    shared < nextPath.length &&
    prevPath[shared] === nextPath[shared]
  ) {
    shared += 1;
  }

  for (let i = prevPath.length - 1; i >= shared; i -= 1) {
    const leaveNode = prevPath[i];
    if (!leaveNode) {
      continue;
    }
    dispatchDirectPointerEvent(
      container,
      leaveNode,
      "onPointerLeave",
      nativeEvent,
      "pointerleave",
      pointerId,
      leavePosition,
      leaveLocal
    );
  }

  for (let i = shared; i < nextPath.length; i += 1) {
    const enterNode = nextPath[i];
    if (!enterNode || !isNodeHittable(enterNode)) {
      continue;
    }
    dispatchDirectPointerEvent(
      container,
      enterNode,
      "onPointerEnter",
      nativeEvent,
      "pointerenter",
      pointerId,
      position,
      localPosition
    );
  }

  if (nextPath.length > 0) {
    container.hoverStates.set(pointerId, {
      path: nextPath,
      position,
      localPosition,
    });
  } else {
    container.hoverStates.delete(pointerId);
  }
}

function clearHoverPath(
  container: CanvasContainer,
  pointerId: number,
  nativeEvent: PointerLikeEvent
): void {
  const previous = container.hoverStates.get(pointerId);
  if (!previous) {
    return;
  }
  container.hoverStates.delete(pointerId);
  const path = previous.path;
  const position = getPointerPosition(container, nativeEvent);
  for (let i = path.length - 1; i >= 0; i -= 1) {
    const leaveNode = path[i];
    if (!leaveNode) {
      continue;
    }
    dispatchDirectPointerEvent(
      container,
      leaveNode,
      "onPointerLeave",
      nativeEvent,
      "pointerleave",
      pointerId,
      position,
      previous.localPosition
    );
  }
}

function dispatchDirectPointerEvent(
  container: CanvasContainer,
  node: SceneNode | null,
  handlerKey: keyof NodeProps,
  nativeEvent: PointerLikeEvent,
  eventType: PointerEventType,
  pointerId: number,
  position: Vec2,
  localPosition: Vec2
): void {
  if (!node) {
    return;
  }
  // A node that is no longer hittable does not get dispatched to. Leave is
  // fired for the *previous* hover owners while they were still on screen; once
  // hidden, the handler is not the one the user's pointer is talking to, and
  // firing into a hidden node is what surfaces as a ghost hover.
  if (!isNodeHittable(node)) {
    return;
  }
  const handler = (node.props as Partial<Record<keyof NodeProps, unknown>>)[
    handlerKey
  ];
  if (typeof handler !== "function") {
    return;
  }
  const state = createPointerEventState({
    container,
    nativeEvent,
    pointerId,
    domType: eventType,
    position,
    localPosition,
    target: node,
  });
  state.setCurrentTarget(node);
  (handler as (event: CanvasPointerEvent) => void)(state.event);
  state.setCurrentTarget(null);
}

function buildNodePath(node: SceneNode | null): SceneNode[] {
  if (!node) {
    return [];
  }
  const path: SceneNode[] = [];
  let current: SceneNode | null = node;
  while (current) {
    // The Canvas root has no pointer handlers of its own; stopping at it
    // (rather than including it) keeps the hover path from tracking a node
    // whose style nothing subscribes to.
    if (current.type === "Canvas") {
      break;
    }
    path.push(current);
    current = current.parent;
  }
  path.reverse();
  return path;
}

/**
 * Node identity of the hover path with non-hittable nodes dropped.
 *
 * The path stored for a pointer is the chain that *received* enter events; if
 * a node on it is later hidden, the leave event for it cannot be delivered
 * (the node is gone from the screen), but the state entry must not keep it
 * around either — a phantom entry makes the next real enter look like a re-enter
 * and leaves a node's hover bookkeeping set forever. This returns the subset
 * actually worth remembering.
 */
function compactHoverPath(path: SceneNode[]): SceneNode[] {
  let kept: SceneNode[] | null = null;
  for (let i = 0; i < path.length; i += 1) {
    const node = path[i];
    if (!node) {
      continue;
    }
    const hittable = isNodeHittable(node);
    if (!hittable && kept === null) {
      kept = path.slice(0, i);
    }
    if (hittable && kept !== null) {
      kept.push(node);
    }
  }
  return kept ?? path;
}

/**
 * Hit-tests from the top of the stack down, skipping any region whose node is
 * not currently hittable. Regions are only rebuilt when the scene or its
 * geometry changes, so a node that was made invisible or had `listening`
 * turned off since is still sitting in the array — testing it here is what
 * stops a hidden node from swallowing the click meant for what is beneath it.
 */
function findHittableRegionAtPoint(
  container: CanvasContainer,
  point: Vec2
): { region: HitRegion; localPoint: Vec2 } | null {
  const regions = container.hitRegions;
  for (let i = regions.length - 1; i >= 0; i -= 1) {
    const region = regions[i];
    if (!region || !isNodeHittable(region.node)) {
      continue;
    }
    const local = getLocalPointForRegion(region, point);
    if (local) {
      return { region, localPoint: local };
    }
  }
  return null;
}

function getLocalPointForRegion(
  region: HitRegion,
  point: Vec2,
  skipBounds = false
): Vec2 | null {
  const inverse = invertTransform(region.transform);
  if (!inverse) {
    return null;
  }
  const local = transformPoint(inverse, point) as Vec2;
  if (skipBounds) {
    return local;
  }

  switch (region.kind) {
    case "Rect":
      return pointInRectRegion(local, region) ? local : null;
    default:
      return null;
  }
}

function pointInRectRegion(point: Vec2, region: RectHitRegion): boolean {
  const [px, py] = point;
  const [ox, oy] = region.origin;
  const [width, height] = region.size;
  if (px < ox || py < oy || px > ox + width || py > oy + height) {
    return false;
  }
  const radius = region.radius;
  if (radius <= 0) {
    return true;
  }

  const clampedRadius = Math.min(
    radius,
    Math.min(Math.abs(width), Math.abs(height)) / 2
  );
  const right = ox + width;
  const bottom = oy + height;

  if (px < ox + clampedRadius && py < oy + clampedRadius) {
    return pointInsideCircle(
      px,
      py,
      ox + clampedRadius,
      oy + clampedRadius,
      clampedRadius
    );
  }
  if (px > right - clampedRadius && py < oy + clampedRadius) {
    return pointInsideCircle(
      px,
      py,
      right - clampedRadius,
      oy + clampedRadius,
      clampedRadius
    );
  }
  if (px < ox + clampedRadius && py > bottom - clampedRadius) {
    return pointInsideCircle(
      px,
      py,
      ox + clampedRadius,
      bottom - clampedRadius,
      clampedRadius
    );
  }
  if (px > right - clampedRadius && py > bottom - clampedRadius) {
    return pointInsideCircle(
      px,
      py,
      right - clampedRadius,
      bottom - clampedRadius,
      clampedRadius
    );
  }

  return true;
}

function pointInsideCircle(
  px: number,
  py: number,
  cx: number,
  cy: number,
  radius: number
): boolean {
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function getPointerPosition(
  container: CanvasContainer,
  event: PointerLikeEvent
): Vec2 {
  const canvas = container.canvas;
  const rect = canvas.getBoundingClientRect();
  const [width, height] = resolveLivePresentationSize(container);
  // Hit regions and node transforms live in presentation-space CSS pixels —
  // the `width`/`height` the scene was laid out against, which is what the
  // renderer draws into the canvas bitmap. A pointer event, though, arrives
  // relative to the element's *displayed* box. A CSS transform on an ancestor
  // (a zoomed or responsive container) scales that box, so `rect.width` no
  // longer matches the presentation width; subtracting `rect.left` and
  // stopping there maps the pointer to the wrong place and every hit test
  // lands where the shape used to be. Normalise the delta by the ratio between
  // the presentation size and the on-screen box so screen position and
  // hit-test position always agree.
  const displayWidth = rect.width || width || 1;
  const displayHeight = rect.height || height || 1;
  return [
    ((event.clientX - rect.left) / displayWidth) * width,
    ((event.clientY - rect.top) / displayHeight) * height,
  ] as Vec2;
}

/**
 * The presentation size the scene is laid out at right now.
 *
 * `container.presentationSize` is only refreshed when a frame draws. Hit
 * regions, though, are rebuilt from committed props the moment a pointer
 * arrives — and a commit that changes the `Canvas` `width`/`height` (an
 * `autoSize` resize, say) has already moved every dependent shape into the new
 * coordinate space. Mapping the pointer with the old drawn size would then test
 * it against regions in the new space, and miss. Resolving the size from the
 * live props keeps pointer mapping and the regions in the same space, which is
 * the space the next frame paints; the cached size is the fallback when there
 * is no scene to ask.
 */
function resolveLivePresentationSize(container: CanvasContainer): Vec2 {
  const root = container.root;
  if (root && root.type === "Canvas") {
    const { width, height } = resolveCanvasSize(
      container,
      (root as SceneNode<"Canvas">).props
    );
    return [width, height];
  }
  return container.presentationSize;
}

function renderNode(
  ctx: CanvasRenderingContext2D,
  node: SceneNode,
  state: RenderState
): void {
  switch (node.type) {
    case "Group":
      renderGroup(ctx, node as SceneNode<"Group">, state);
      break;
    case "Rect":
      renderRect(ctx, node as SceneNode<"Rect">, state);
      break;
    case "Path":
      renderPath(ctx, node as SceneNode<"Path">, state);
      break;
    case "Text":
      renderText(ctx, node as SceneNode<"Text">, state);
      break;
    default:
      if (!warnedNodeTypes.has(node.type)) {
        warnedNodeTypes.add(node.type);
        console.warn(
          `[rvello] Node type "${node.type}" is not yet implemented in the preview renderer.`
        );
      }
      break;
  }
}

function renderGroup(
  ctx: CanvasRenderingContext2D,
  node: SceneNode<"Group">,
  parentState: RenderState
): void {
  if (node.props.visible === false) {
    return;
  }

  ctx.save();
  applyCanvasTransform(ctx, resolveNodeTransform(node.props, node.dragOffset));
  const opacity = parentState.opacity * (node.props.opacity ?? 1);
  const nextState: RenderState = { opacity };

  for (const child of node.children) {
    renderNode(ctx, child, nextState);
  }

  ctx.restore();
}

function renderRect(
  ctx: CanvasRenderingContext2D,
  node: SceneNode<"Rect">,
  parentState: RenderState
): void {
  if (node.props.visible === false) {
    return;
  }

  ctx.save();
  applyCanvasTransform(ctx, resolveNodeTransform(node.props, node.dragOffset));

  const opacity = parentState.opacity * (node.props.opacity ?? 1);
  const [x, y] = resolveRectOrigin(node.props);
  const [width, height] = resolveRectSize(node.props);
  const radius = resolveCornerRadius(node.props.radius, width, height);

  ctx.beginPath();
  drawRoundedRectPath(ctx, x, y, width, height, radius);

  const fill = resolvePaint(node.props.fill);
  if (fill) {
    ctx.globalAlpha = opacity;
    ctx.fillStyle = fill;
    ctx.fill();
  }

  if (node.props.stroke) {
    ctx.globalAlpha = opacity;
    applyStroke(ctx, node.props.stroke);
    ctx.stroke();
  }

  ctx.restore();
}

function renderPath(
  ctx: CanvasRenderingContext2D,
  node: SceneNode<"Path">,
  parentState: RenderState
): void {
  if (node.props.visible === false) {
    return;
  }

  ctx.save();
  applyCanvasTransform(ctx, resolveNodeTransform(node.props, node.dragOffset));

  const opacity = parentState.opacity * (node.props.opacity ?? 1);
  const pathData = node.props.d;

  if (!pathData) {
    ctx.restore();
    return;
  }

  try {
    const path = new Path2D(pathData);
    const fillRule = node.props.fillRule === "evenodd" ? "evenodd" : "nonzero";

    const fill = resolvePaint(node.props.fill);
    if (fill) {
      ctx.globalAlpha = opacity;
      ctx.fillStyle = fill;
      ctx.fill(path, fillRule);
    }

    if (node.props.stroke) {
      ctx.globalAlpha = opacity;
      applyStroke(ctx, node.props.stroke);
      ctx.stroke(path);
    }
  } catch (error) {
    console.warn("[rvello] Invalid SVG path data:", pathData, error);
  }

  ctx.restore();
}

function renderText(
  ctx: CanvasRenderingContext2D,
  node: SceneNode<"Text">,
  parentState: RenderState
): void {
  if (node.props.visible === false) {
    return;
  }

  const { text, font, align, maxWidth } = node.props;
  const origin = resolveTextOrigin(node.props);
  if (!text) {
    return;
  }

  ctx.save();
  applyCanvasTransform(ctx, resolveNodeTransform(node.props, node.dragOffset));

  const opacity = parentState.opacity * (node.props.opacity ?? 1);
  const fillStyle =
    resolvePaint(node.props.fill) ?? rgbaToCss({ r: 0, g: 0, b: 0, a: 1 });
  ctx.globalAlpha = opacity;
  ctx.fillStyle = fillStyle;

  const fontSize = font?.size ?? 16;
  const fontStyle = font?.style ?? "normal";
  const fontWeight = font?.weight ?? "normal";
  const fontFamily = font?.family ?? "sans-serif";
  ctx.font = `${fontStyle} ${fontWeight} ${fontSize}px ${fontFamily}`;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";

  const metrics = ctx.measureText("Mg");
  const ascent = metrics.actualBoundingBoxAscent || fontSize * 0.8;
  const descent = metrics.actualBoundingBoxDescent || fontSize * 0.2;
  const lineHeight = font?.lineHeight ?? ascent + descent;

  const lines = wrapTextLines(ctx, text, maxWidth);
  let y = origin[1] + ascent;
  for (const line of lines) {
    const offsetX = alignOffset(align, maxWidth ?? 0, line.width);
    ctx.fillText(line.text, origin[0] + offsetX, y);
    y += lineHeight;
  }

  ctx.restore();
}

function applyStroke(
  ctx: CanvasRenderingContext2D,
  stroke: RectProps["stroke"]
): void {
  if (!stroke) {
    return;
  }

  const strokeStyle = resolvePaint(stroke.paint);
  if (!strokeStyle) {
    return;
  }

  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = stroke.width;
  ctx.lineJoin = stroke.join ?? "miter";
  ctx.lineCap = stroke.cap ?? "butt";
  ctx.miterLimit = stroke.miterLimit ?? 10;
  if (stroke.dash) {
    ctx.setLineDash(stroke.dash as number[]);
  } else {
    ctx.setLineDash([]);
  }
}

function applyCanvasTransform(
  ctx: CanvasRenderingContext2D,
  transform?: Mat3
): void {
  if (!transform) {
    return;
  }
  const [a, b, c, d, e, f] = transform;
  ctx.transform(a, b, c, d, e, f);
}

function resolvePaint(paint?: Paint): string | undefined {
  if (!paint) {
    return undefined;
  }
  if (paint.kind === "solid") {
    const rgba = paintToRgba(paint);
    if (rgba) {
      return rgbaToCss(rgba);
    }
  }

  if (!warnedPaintKinds.has(paint.kind)) {
    warnedPaintKinds.add(paint.kind);
    console.warn(
      `[rvello] Paint kind "${paint.kind}" is not yet implemented in the preview renderer.`
    );
  }
  return undefined;
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth?: number
): { text: string; width: number }[] {
  const lines: { text: string; width: number }[] = [];
  const rawLines = text.split(LINE_SPLIT_REGEX);
  const wrap = Boolean(maxWidth && maxWidth > 0);

  for (const rawLine of rawLines) {
    if (!wrap) {
      const width = ctx.measureText(rawLine).width;
      lines.push({ text: rawLine, width });
      continue;
    }

    const words = rawLine.trim().split(WHITESPACE_SPLIT_REGEX).filter(Boolean);
    if (words.length === 0) {
      lines.push({ text: "", width: 0 });
      continue;
    }

    let current = "";
    let currentWidth = 0;

    for (const word of words) {
      const next = current ? `${current} ${word}` : word;
      const nextWidth = ctx.measureText(next).width;
      if (!current || nextWidth <= (maxWidth ?? 0)) {
        current = next;
        currentWidth = nextWidth;
      } else {
        lines.push({ text: current, width: currentWidth });
        current = word;
        currentWidth = ctx.measureText(word).width;
      }
    }

    if (current) {
      lines.push({ text: current, width: currentWidth });
    }
  }

  return lines;
}

function alignOffset(
  align: TextProps["align"],
  maxWidth: number,
  lineWidth: number
): number {
  const width = maxWidth > 0 ? maxWidth : lineWidth;
  if (align === "center") {
    return (width - lineWidth) / 2;
  }
  if (align === "end") {
    return width - lineWidth;
  }
  return 0;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): void {
  if (radius <= 0) {
    ctx.rect(x, y, width, height);
    return;
  }

  const r = Math.min(radius, Math.min(Math.abs(width), Math.abs(height)) / 2);
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}
