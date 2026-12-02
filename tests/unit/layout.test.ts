import { describe, expect, it } from 'vitest';
import {
	computeLayout,
	pageAt,
	positionFromScroll,
	scrollFromPosition,
	scrollScale,
	tilesFor,
	visibleRange,
	MAX_SCROLL_HEIGHT,
} from '../../src/lib/viewer/layout';

const sizes = [
	{ w: 600, h: 800 },
	{ w: 600, h: 800 },
	{ w: 800, h: 600 },
];

describe('layout', () => {
	const l = computeLayout(sizes, 1, 10, 1000);
	it('stacks pages with gaps and centres them', () => {
		expect([...l.tops]).toEqual([10, 820, 1630]);
		expect(l.totalHeight).toBe(2240);
		expect(l.lefts[0]).toBe(200);
		expect(l.lefts[2]).toBe(100);
	});
	it('finds pages by y', () => {
		expect(pageAt(l, 0)).toBe(0);
		expect(pageAt(l, 819)).toBe(0);
		expect(pageAt(l, 820)).toBe(1);
		expect(pageAt(l, 99999)).toBe(2);
		expect(visibleRange(l, 500, 1700)).toEqual([0, 2]);
	});
	it('a position in the gap belongs to the next page', () => {
		expect(positionFromScroll(l, 815, 0, 1000)).toEqual({ page: 1, y: -5, x: 0 });
	});
	it('positions survive zoom changes', () => {
		// Viewport centre 50 px right of the page centre.
		const pos = positionFromScroll(l, 1000, 50, 1000);
		expect(pos).toEqual({ page: 1, y: 180, x: 50 });
		const l2 = computeLayout(sizes, 2, 10, 1000);
		const s2 = scrollFromPosition(l2, pos, 1000);
		const back = positionFromScroll(l2, s2.top, s2.left, 1000);
		expect(back.page).toBe(1);
		expect(back.y).toBeCloseTo(180);
		expect(back.x).toBeCloseTo(50);
	});
	it('scales scroll height past the browser cap', () => {
		expect(scrollScale(1000)).toBe(1);
		expect(scrollScale(MAX_SCROLL_HEIGHT * 3)).toBe(3);
	});
	it('covers a region with tiles', () => {
		const t = tilesFor({ x0: 0, y0: 600, x1: 1100, y1: 900 }, 1200, 1000, 512);
		expect(t.map((x) => `${x.x},${x.y},${x.w},${x.h}`)).toEqual([
			'0,512,512,488',
			'512,512,512,488',
			'1024,512,176,488',
		]);
	});
});
