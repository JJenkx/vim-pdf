// Pure layout and position math for the page viewer. Positions are stored as a page
// plus offsets in PDF points, so they survive zoom and window-size changes.

import type { PageSize } from '../engine/types';

export interface Position {
	page: number;
	/** Horizontal offset in points of the viewport's centre from the page's centre (Sioyek style). */
	x: number;
	/** Points from the top of `page` to the top edge of the viewport. */
	y: number;
}

export interface Layout {
	zoom: number;
	gap: number;
	/** Display sizes in CSS px, after rotation and zoom. */
	widths: Float64Array;
	heights: Float64Array;
	/** Top of each page in CSS px. */
	tops: Float64Array;
	/** Left of each page in CSS px (pages are centred in the content width). */
	lefts: Float64Array;
	totalWidth: number;
	totalHeight: number;
	/** Size of each page in points after rotation. */
	sizes: PageSize[];
}

export function rotateSizes(sizes: PageSize[], rotation: number): PageSize[] {
	return rotation % 180 ? sizes.map((s) => ({ w: s.h, h: s.w })) : sizes;
}

export function computeLayout(sizes: PageSize[], zoom: number, gap: number, viewportWidth: number): Layout {
	const n = sizes.length;
	const widths = new Float64Array(n);
	const heights = new Float64Array(n);
	const tops = new Float64Array(n);
	const lefts = new Float64Array(n);
	let maxW = 0;
	let y = gap;
	for (let i = 0; i < n; i++) {
		widths[i] = sizes[i].w * zoom;
		heights[i] = sizes[i].h * zoom;
		tops[i] = y;
		y += heights[i] + gap;
		if (widths[i] > maxW) maxW = widths[i];
	}
	const totalWidth = Math.max(viewportWidth, maxW + 2 * gap);
	for (let i = 0; i < n; i++) lefts[i] = (totalWidth - widths[i]) / 2;
	return { zoom, gap, widths, heights, tops, lefts, totalWidth, totalHeight: y, sizes };
}

/** Index of the page containing content-y (or the nearest one). */
export function pageAt(l: Layout, y: number): number {
	const t = l.tops;
	let lo = 0;
	let hi = t.length - 1;
	if (hi < 0) return 0;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (t[mid] <= y) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

/** Pages intersecting [y0, y1], inclusive. */
export function visibleRange(l: Layout, y0: number, y1: number): [number, number] {
	const a = pageAt(l, y0);
	let b = pageAt(l, y1);
	if (b < a) b = a;
	return [a, b];
}

export function positionFromScroll(l: Layout, scrollTop: number, scrollLeft: number, viewportWidth: number): Position {
	let page = pageAt(l, scrollTop);
	// In the gap below a page: the position belongs to the next page (small negative y),
	// so "top of page N" is recorded as page N.
	if (page + 1 < l.tops.length && scrollTop >= l.tops[page] + l.heights[page]) page++;
	return {
		page,
		y: (scrollTop - l.tops[page]) / l.zoom,
		x: (scrollLeft + viewportWidth / 2 - (l.lefts[page] + l.widths[page] / 2)) / l.zoom,
	};
}

export function scrollFromPosition(l: Layout, p: Position, viewportWidth: number): { top: number; left: number } {
	const page = Math.max(0, Math.min(p.page, l.tops.length - 1));
	return {
		top: l.tops[page] + p.y * l.zoom,
		left: l.lefts[page] + l.widths[page] / 2 + p.x * l.zoom - viewportWidth / 2,
	};
}

/** Zoom at which page `i` fills the viewport width (minus the gaps). */
export function fitWidthZoom(sizes: PageSize[], i: number, viewportWidth: number, gap: number): number {
	const s = sizes[i] ?? sizes[0];
	return s ? Math.max(0.05, (viewportWidth - 2 * gap) / s.w) : 1;
}

export function fitHeightZoom(sizes: PageSize[], i: number, viewportHeight: number, gap: number): number {
	const s = sizes[i] ?? sizes[0];
	return s ? Math.max(0.05, (viewportHeight - 2 * gap) / s.h) : 1;
}

/**
 * Browsers cap element heights (lower in Firefox). Past this, the scroll container's
 * height is scaled down and positions are mapped through the factor.
 */
export const MAX_SCROLL_HEIGHT = 8_000_000;

export function scrollScale(totalHeight: number): number {
	return totalHeight > MAX_SCROLL_HEIGHT ? totalHeight / MAX_SCROLL_HEIGHT : 1;
}

/** Tile rectangles (device px) covering a region of a page render. */
export function tilesFor(
	region: { x0: number; y0: number; x1: number; y1: number },
	fullW: number,
	fullH: number,
	size: number,
): { x: number; y: number; w: number; h: number }[] {
	const out: { x: number; y: number; w: number; h: number }[] = [];
	const cx0 = Math.max(0, Math.floor(region.x0 / size));
	const cy0 = Math.max(0, Math.floor(region.y0 / size));
	const cx1 = Math.min(Math.ceil(fullW / size) - 1, Math.floor(region.x1 / size));
	const cy1 = Math.min(Math.ceil(fullH / size) - 1, Math.floor(region.y1 / size));
	for (let ty = cy0; ty <= cy1; ty++)
		for (let tx = cx0; tx <= cx1; tx++) {
			const x = tx * size;
			const y = ty * size;
			out.push({ x, y, w: Math.min(size, fullW - x), h: Math.min(size, fullH - y) });
		}
	return out;
}
