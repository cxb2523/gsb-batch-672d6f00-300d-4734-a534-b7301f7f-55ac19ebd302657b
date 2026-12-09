/**
 * A surface is one WebGL context shared by many renderers. Every renderer owns a private,
 * non-overlapping tile in the backing canvas, so one renderer's resizes and clears can never
 * touch another renderer's pixels. The surface keeps the backing canvas just large enough to
 * hold every active tile, and reflows tiles when demands change.
 */
import { OffscreenWebGLError } from '../errors';
import { err, ok, type Result } from '../fx/result';
import type { GL } from './webgl';

export type SurfaceCanvas = HTMLCanvasElement | OffscreenCanvas;

export interface SurfaceDemand {
	readonly width: number;
	readonly height: number;
	/** Only renderers with linked programs claim visible space. */
	readonly active: boolean;
}

export interface SurfaceClaim {
	update(demand: SurfaceDemand): void;
	release(): void;
}

/** A renderer's private rectangle inside the backing canvas. */
export interface SurfaceRegion {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface Surface {
	readonly canvas: SurfaceCanvas;
	readonly gl: GL;
	/** Whether `gl` is a WebGL2 context. */
	readonly webgl2: boolean;
	/**
	 * Called after a layout change with the new tile. `reallocated` is true when the backing
	 * canvas was resized (its drawing buffer was discarded and the tile needs an immediate repaint).
	 */
	claim(demand: SurfaceDemand, onRelayout?: (region: SurfaceRegion, reallocated: boolean) => void): SurfaceClaim;
	/** Recomputes the tile layout, growing or shrinking the backing canvas to fit it. */
	fit(): void;
}

type Size = readonly [width: number, height: number];

interface Layout {
	readonly regions: SurfaceRegion[];
	readonly size: Size;
}

/**
 * Packs tiles into rows by width (each row as tall as its tallest tile) and returns every
 * tile's rectangle plus the total backing size. Inactive demands are ignored. Pure.
 */
export function computeLayout(demands: Iterable<SurfaceDemand>): Layout {
	const tiles = Array.from(demands).filter((demand) => demand.active);
	const maxWidth = Math.max(1, ...tiles.map((tile) => tile.width));
	const regions: SurfaceRegion[] = [];
	let x = 0;
	let y = 0;
	let rowHeight = 0;
	for (const tile of tiles) {
		if (x > 0 && x + tile.width > maxWidth) {
			y += rowHeight;
			x = 0;
			rowHeight = 0;
		}
		regions.push({ x, y, width: tile.width, height: tile.height });
		x += tile.width;
		rowHeight = Math.max(rowHeight, tile.height);
	}
	return { regions, size: [Math.max(1, maxWidth), Math.max(1, y + rowHeight)] };
}

/** Coerces a possibly fractional or non-finite dimension into a positive integer canvas size. */
const clampDim = (value: number): number => {
	if (!Number.isFinite(value) || value < 1) return 1;
	return Math.max(1, Math.round(value));
};

/** The backing size needed for `demands`, or `null` if the current size is fine. Pure. */
export function fitSize(current: Size, demands: Iterable<SurfaceDemand>): Size | null {
	const active = Array.from(demands).filter((demand) => demand.active);
	if (!active.length) return null;
	const [width, height] = computeLayout(active).size;
	const next: Size = [clampDim(width), clampDim(height)];
	// Grow to exactly fit the tiles; shrink only when the canvas is much larger than needed,
	// to avoid thrashing on small resizes.
	if (current[0] < next[0] || current[1] < next[1]) return next;
	if (current[0] * current[1] > 2 * next[0] * next[1]) return next;
	return null;
}

const sameRegion = (a: SurfaceRegion, b: SurfaceRegion) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const sameDemand = (a: SurfaceDemand, b: SurfaceDemand) => a.width === b.width && a.height === b.height && a.active === b.active;

export function createSurface(canvas: SurfaceCanvas, { webgl2 = false }: { webgl2?: boolean } = {}): Result<Surface, OffscreenWebGLError> {
	const gl = (canvas as HTMLCanvasElement).getContext(webgl2 ? 'webgl2' : 'webgl') as GL | null;
	if (!gl)
		return err(
			new OffscreenWebGLError(
				'unsupported',
				webgl2 ? 'WebGL2 is not supported; set webgl2 to false to render with WebGL1' : 'WebGL is not supported'
			)
		);

	interface Entry {
		demand: SurfaceDemand;
		region: SurfaceRegion;
		/** False until the claim becomes active for the first time (its renderer's first paint). */
		activated: boolean;
		onRelayout?: (region: SurfaceRegion, reallocated: boolean) => void;
	}

	const entries = new Map<SurfaceClaim, Entry>();

	const activeEntries = () => Array.from(entries.values()).filter((entry) => entry.demand.active);

	/**
	 * Recomputes every tile, resizes the backing canvas first (when needed), then updates regions.
	 * All region state is committed before any callback runs, so a repaint triggered by one
	 * renderer can never observe a half-updated layout or re-enter the computation. A claim's first
	 * activation is not a reflow: the renderer is about to paint its tile for the first time.
	 */
	const relayout = (silent = false) => {
		const active = activeEntries();
		const demands = active.map((entry) => entry.demand);
		const next = fitSize([canvas.width, canvas.height], demands);
		// Reallocating a WebGL canvas discards its drawing buffer, so established tiles repaint.
		const reallocated = !!next;
		if (next) {
			canvas.width = next[0];
			canvas.height = next[1];
		}
		const { regions } = computeLayout(demands);
		// Phase 1: commit every region and decide which callbacks are due, without running any.
		const pending: { entry: Entry; region: SurfaceRegion; reallocated: boolean }[] = [];
		active.forEach((entry, index) => {
			const region = regions[index];
			const firstActivation = !entry.activated;
			entry.activated = true;
			const moved = !sameRegion(entry.region, region);
			entry.region = region;
			if (silent) return;
			// First activation hands over the tile (no repaint: the owner is about to paint it);
			// later changes carry `reallocated` when the drawing buffer was discarded.
			if (firstActivation) pending.push({ entry, region, reallocated: false });
			else if (reallocated || moved) pending.push({ entry, region, reallocated });
		});
		// Phase 2: notify after the layout is fully committed, so callbacks cannot observe partial state.
		pending.forEach(({ entry, region, reallocated: wasReallocated }) => entry.onRelayout?.(region, wasReallocated));
	};

	return ok({
		canvas,
		gl,
		webgl2,
		claim(initial, onRelayout) {
			const claim: SurfaceClaim = {
				update: (demand) => {
					const entry = entries.get(claim);
					if (!entry || sameDemand(entry.demand, demand)) return;
					entry.demand = demand;
					relayout();
				},
				release: () => {
					if (!entries.delete(claim)) return;
					relayout();
				},
			};
			entries.set(claim, {
				demand: initial,
				region: { x: 0, y: 0, width: initial.width, height: initial.height },
				activated: false,
				onRelayout,
			});
			relayout(true);
			return claim;
		},
		fit: () => relayout(),
	});
}
