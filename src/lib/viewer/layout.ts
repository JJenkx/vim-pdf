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
	/** Columns: 1 normally, more in the grid view. Page i is in row floor(i / cols). */
	cols: number;
	/** Top and height of each row in CSS px (a row is one page in a single column). */
	rowTops: Float64Array;
	rowHeights: Float64Array;
	totalWidth: number;
	totalHeight: number;
	/** Size of each page in points after rotation. */
	sizes: PageSize[];
}

export function rotateSizes(sizes: PageSize[], rotation: number): PageSize[] {
	return rotation % 180 ? sizes.map((s) => ({ w: s.h, h: s.w })) : sizes;
}

export function computeLayout(sizes: PageSize[], zoom: number, gap: number, viewportWidth: number, cols = 1): Layout {
	const n = sizes.length;
	cols = Math.max(1, Math.min(cols, n || 1));
	const rows = Math.ceil(n / cols);
	const widths = new Float64Array(n);
	const heights = new Float64Array(n);
	const tops = new Float64Array(n);
	const lefts = new Float64Array(n);
	const rowTops = new Float64Array(rows);
	const rowHeights = new Float64Array(rows);
	let maxW = 0;
	for (let i = 0; i < n; i++) {
		widths[i] = sizes[i].w * zoom;
		heights[i] = sizes[i].h * zoom;
		if (widths[i] > maxW) maxW = widths[i];
	}
	let y = gap;
	for (let r = 0; r < rows; r++) {
		let h = 0;
		for (let i = r * cols; i < Math.min(n, (r + 1) * cols); i++) h = Math.max(h, heights[i]);
		rowTops[r] = y;
		rowHeights[r] = h;
		// Pages of mixed sizes are centred vertically in their row (only matters in a grid).
		for (let i = r * cols; i < Math.min(n, (r + 1) * cols); i++) tops[i] = y + (cols > 1 ? (h - heights[i]) / 2 : 0);
		y += h + gap;
	}
	const gridW = cols * maxW + (cols - 1) * gap;
	const totalWidth = Math.max(viewportWidth, gridW + 2 * gap);
	const x0 = (totalWidth - gridW) / 2;
	for (let i = 0; i < n; i++) {
		lefts[i] = cols > 1 ? x0 + (i % cols) * (maxW + gap) + (maxW - widths[i]) / 2 : (totalWidth - widths[i]) / 2;
	}
	return { zoom, gap, widths, heights, tops, lefts, cols, rowTops, rowHeights, totalWidth, totalHeight: y, sizes };
}

/** Columns that fit the viewport at a zoom (the widest page sets the cell width). */
export function gridColumns(sizes: PageSize[], zoom: number, gap: number, viewportWidth: number): number {
	let maxW = 0;
	for (const s of sizes) if (s.w > maxW) maxW = s.w;
	if (!maxW) return 1;
	return Math.max(1, Math.floor((viewportWidth - gap) / (maxW * zoom + gap)));
}

/** Zoom at which `cols` columns fill the viewport width. */
export function gridZoom(sizes: PageSize[], cols: number, gap: number, viewportWidth: number): number {
	let maxW = 0;
	for (const s of sizes) if (s.w > maxW) maxW = s.w;
	if (!maxW) return 1;
	return Math.max(0.01, (viewportWidth - gap - cols * gap) / cols / maxW - 1e-6);
}

/** Index of the row containing content-y (or the nearest one). */
export function rowAt(l: Layout, y: number): number {
	const t = l.rowTops;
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

/** Index of the page containing content-y (or the nearest one); in a grid, the row's first page. */
export function pageAt(l: Layout, y: number): number {
	return rowAt(l, y) * l.cols;
}

/** The page under a content point, or -1 between pages. */
export function pageAtPoint(l: Layout, x: number, y: number): number {
	const r = rowAt(l, y);
	for (let i = r * l.cols; i < Math.min(l.tops.length, (r + 1) * l.cols); i++) {
		if (x >= l.lefts[i] && x <= l.lefts[i] + l.widths[i] && y >= l.tops[i] && y <= l.tops[i] + l.heights[i]) return i;
	}
	return -1;
}

/** Pages intersecting [y0, y1], inclusive (whole rows in a grid). */
export function visibleRange(l: Layout, y0: number, y1: number): [number, number] {
	const a = rowAt(l, y0);
	const b = Math.max(a, rowAt(l, y1));
	return [a * l.cols, Math.min(l.tops.length - 1, (b + 1) * l.cols - 1)];
}

export function positionFromScroll(l: Layout, scrollTop: number, scrollLeft: number, viewportWidth: number): Position {
	let row = rowAt(l, scrollTop);
	// In the gap below a row: the position belongs to the next one (small negative y),
	// so "top of page N" is recorded as page N. One pixel of tolerance: browsers round
	// scrollTop, which can land a hair above the gap.
	if (row + 1 < l.rowTops.length && scrollTop >= l.rowTops[row] + l.rowHeights[row] - 1) row++;
	const page = row * l.cols;
	return {
		page,
		y: (scrollTop - l.rowTops[row]) / l.zoom,
		x: (scrollLeft + viewportWidth / 2 - (l.lefts[page] + l.widths[page] / 2)) / l.zoom,
	};
}

export function scrollFromPosition(l: Layout, p: Position, viewportWidth: number): { top: number; left: number } {
	const page = Math.max(0, Math.min(p.page, l.tops.length - 1));
	const row = Math.floor(page / l.cols);
	if (l.cols > 1) {
		// A grid scrolls by rows; the horizontal offset doesn't apply.
		return { top: l.rowTops[row] + p.y * l.zoom, left: 0 };
	}
	return {
		top: l.rowTops[row] + p.y * l.zoom,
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

export type Rect = [number, number, number, number];

/** A rectangle in unrotated page points to the rotated page's points. */
export function rotateRect(r: Rect, raw: PageSize, rotation: number): Rect {
	const pt = (x: number, y: number): [number, number] => {
		switch (rotation) {
			case 90:
				return [raw.h - y, x];
			case 180:
				return [raw.w - x, raw.h - y];
			case 270:
				return [y, raw.w - x];
			default:
				return [x, y];
		}
	};
	const [ax, ay] = pt(r[0], r[1]);
	const [bx, by] = pt(r[2], r[3]);
	return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

/** A point on the rotated page (points) back to unrotated page points. */
export function unrotatePoint(x: number, y: number, raw: PageSize, rotation: number): [number, number] {
	switch (rotation) {
		case 90:
			return [y, raw.h - x];
		case 180:
			return [raw.w - x, raw.h - y];
		case 270:
			return [raw.w - y, x];
		default:
			return [x, y];
	}
}
