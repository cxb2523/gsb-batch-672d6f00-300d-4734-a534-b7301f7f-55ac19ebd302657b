import { describe, expect, it } from 'vitest';
import { computeLayout, fitSize, type SurfaceDemand } from '../../packages/core/src/renderer/surface';

const demand = (width: number, height: number, active = true): SurfaceDemand => ({ width, height, active });

describe('surface tile layout', () => {
	it('gives a single active tile the whole backing area starting at the origin', () => {
		const { regions, size } = computeLayout([demand(40, 20)]);
		expect(regions).toEqual([{ x: 0, y: 0, width: 40, height: 20 }]);
		expect(size).toEqual([40, 20]);
	});

	it('packs tiles that fit the widest row side by side', () => {
		const { regions } = computeLayout([demand(8, 8), demand(8, 4), demand(4, 4)]);
		// Row width is bounded by the widest tile (8), so the 4px tile wraps to a second row.
		expect(regions).toEqual([
			{ x: 0, y: 0, width: 8, height: 8 },
			{ x: 0, y: 8, width: 8, height: 4 },
			{ x: 0, y: 12, width: 4, height: 4 },
		]);
	});

	it('never produces overlapping tiles', () => {
		const { regions } = computeLayout([demand(10, 6), demand(10, 6), demand(5, 5), demand(7, 3)]);
		for (let i = 0; i < regions.length; i++) {
			for (let j = i + 1; j < regions.length; j++) {
				const a = regions[i];
				const b = regions[j];
				const overlaps = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
				expect(overlaps).toBe(false);
			}
		}
	});

	it('ignores inactive demands', () => {
		const { regions, size } = computeLayout([demand(8, 8, false), demand(4, 4)]);
		expect(regions).toEqual([{ x: 0, y: 0, width: 4, height: 4 }]);
		expect(size).toEqual([4, 4]);
	});

	it('reports no required size when there are no active demands', () => {
		expect(fitSize([100, 100], [demand(8, 8, false)])).toBeNull();
	});

	it('grows the backing canvas to fit the tiles and otherwise leaves it alone', () => {
		expect(fitSize([1, 1], [demand(40, 20)])).toEqual([40, 20]);
		// Already large enough: no reallocation, preserving the drawing buffer.
		expect(fitSize([40, 20], [demand(40, 20)])).toBeNull();
	});

	it('shrinks only once the canvas is much larger than the tiles', () => {
		// A small difference is kept to avoid thrashing; more than 2x the area triggers a shrink.
		expect(fitSize([8, 8], [demand(8, 4)])).toBeNull();
		expect(fitSize([16, 16], [demand(4, 4)])).toEqual([4, 4]);
	});

	it('coerces fractional and non-finite dimensions to positive integers', () => {
		expect(fitSize([1, 1], [demand(4.7, 2.2)])).toEqual([5, 2]);
		expect(fitSize([1, 1], [demand(Number.NaN, 8)])).toEqual([1, 8]);
	});
});
