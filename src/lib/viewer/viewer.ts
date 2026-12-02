// The page viewer. Plain TypeScript that owns its own DOM; Svelte mounts it once.
// The browser scrolls natively (on the compositor), workers fill pages in behind it:
// previews during fast scrolling, screen resolution once it slows, 512 px tiles past
// fit-width. The main thread never draws a PDF, it only copies bitmaps.

import type { PageSize } from '../engine/types';
import { Prio, type RenderPool } from '../workers/pool';
import { BitmapCache } from './bitmap-cache';
import type { Box } from './margins';
import {
	computeLayout,
	fitHeightZoom,
	fitWidthZoom,
	gridColumns,
	gridZoom,
	pageAt,
	pageAtPoint,
	positionFromScroll,
	rotateRect,
	rotateSizes,
	unrotatePoint,
	scrollFromPosition,
	scrollScale,
	tilesFor,
	visibleRange,
	type Layout,
	type Position,
	type Rect,
} from './layout';

export interface ViewerPrefs {
	gap: number;
	cacheBytes: number;
	previewCacheBytes: number;
	previewScale: number;
	tileSize: number;
	/** Viewport heights per second above which only previews are requested. */
	fastScrollSpeed: number;
	zoomSettleMs: number;
	upgradeDelayMs: number;
	/** Zooming out until two pages fit side by side switches to the grid. */
	tileOnZoomOut: boolean;
	/** Columns when the grid is turned on at a zoom too large for two. */
	gridColumns: number;
}

export const DEFAULT_VIEWER_PREFS: ViewerPrefs = {
	gap: 8,
	cacheBytes: 512 * 1024 * 1024,
	previewCacheBytes: 128 * 1024 * 1024,
	previewScale: 0.2,
	tileSize: 512,
	fastScrollSpeed: 3,
	zoomSettleMs: 150,
	upgradeDelayMs: 100,
	tileOnZoomOut: true,
	gridColumns: 4,
};

/** Something drawn over a page: a rectangle in unrotated page points. */
export interface PageMark {
	r: Rect;
	cls: string;
	color?: string;
	/** Text shown at the rectangle's top-left (keyboard hints). */
	label?: string;
}

/** A point on a page in unrotated page points. */
export interface PagePoint {
	page: number;
	x: number;
	y: number;
}

export interface ViewerSnapshot {
	page: number;
	pageCount: number;
	zoom: number;
	rotation: number;
	grid: boolean;
	cols: number;
}

interface Slot {
	page: number;
	el: HTMLDivElement;
	base: HTMLCanvasElement;
	/** Key and quality (1 preview, 2 screen) of the bitmap drawn on `base`. */
	baseKey: string | null;
	baseQuality: number;
	tiles: Map<string, HTMLCanvasElement>;
	marks: HTMLDivElement | null;
	badge: HTMLDivElement | null;
}

const isPreview = (k: string) => k.includes('|p|');
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 32;

export class Viewer {
	readonly scroller: HTMLDivElement;
	private spacer: HTMLDivElement;
	private layer: HTMLDivElement;
	private hash = '';
	private rawSizes: PageSize[] = [];
	private sizes: PageSize[] = [];
	rotation = 0;
	private layout: Layout | null = null;
	zoom = 1;
	/** Which fit to keep when the window resizes. */
	fit: 'width' | 'height' | 'none' = 'width';
	private factor = 1;
	private slots = new Map<number, Slot>();
	private cache: BitmapCache;
	private previews: BitmapCache;
	/** Keys submitted to the pool and not yet resolved. */
	private inflight = new Map<string, number>();
	private reqSeq = 0;
	private margins = new Map<number, [number, number, number, number] | null>();
	private raf = 0;
	private dpr = window.devicePixelRatio || 1;
	private lastScroll = { t: 0, top: 0 };
	private speed = 0;
	private direction = 1;
	private upgradeTimer = 0;
	private gesture: { zoom: number; top: number; left: number; ax: number; ay: number } | null = null;
	private pendingZoom = 1;
	private zoomTimer = 0;
	private resizeObs: ResizeObserver;
	private vw = 0;
	private vh = 0;
	/** Measurements for the performance budgets (cheap; read by benchmarks). */
	readonly stats = {
		/** Longest time a visible page stayed blank, ms. */
		maxBlankMs: 0,
		/** Time from scrolling stopping to every visible page being sharp, ms (last scroll). */
		settleMs: 0,
		/** From load() to the first sharp page, ms. */
		firstSharpMs: 0,
	};
	private blankSince = new Map<number, number>();
	private loadT0 = 0;
	private settleT0 = 0;
	onChange?: (s: ViewerSnapshot) => void;
	onScrollSettled?: () => void;
	/** Once per load(), when the first page is sharp. */
	onFirstSharp?: () => void;
	/** Overlays for a page: search matches, highlights, selection, hints. */
	marksFor?: (page: number) => PageMark[];
	/** A short label in the page's corner (match counts in the grid). */
	badgeFor?: (page: number) => string;
	/** Grid view: several pages per row. */
	grid = false;
	/** The outlined page in the grid; h/j/k/l move it. */
	focus = 0;

	constructor(
		host: HTMLElement,
		private pool: RenderPool,
		public prefs: ViewerPrefs = DEFAULT_VIEWER_PREFS,
	) {
		this.cache = new BitmapCache(prefs.cacheBytes);
		this.previews = new BitmapCache(prefs.previewCacheBytes);
		this.scroller = document.createElement('div');
		this.scroller.className = 'vp-scroller';
		this.scroller.tabIndex = -1;
		this.spacer = document.createElement('div');
		this.spacer.className = 'vp-spacer';
		this.layer = document.createElement('div');
		this.layer.className = 'vp-layer';
		this.scroller.append(this.spacer, this.layer);
		host.append(this.scroller);
		this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
		this.scroller.addEventListener('wheel', this.onWheel, { passive: false });
		this.resizeObs = new ResizeObserver(() => this.onResize());
		this.resizeObs.observe(this.scroller);
		this.vw = this.scroller.clientWidth;
		this.vh = this.scroller.clientHeight;
	}

	// ---------------------------------------------------------------- document

	get pageCount() {
		return this.sizes.length;
	}

	get documentHash() {
		return this.hash;
	}

	get pageSizes(): readonly PageSize[] {
		return this.sizes;
	}

	/** Page sizes before the view's rotation. */
	get rawPageSizes(): readonly PageSize[] {
		return this.rawSizes;
	}

	/** Pages at least partly on screen. */
	visiblePages(): number[] {
		const l = this.layout;
		if (!l || !this.pageCount) return [];
		const [a, b] = visibleRange(l, this.top, this.top + this.vh);
		const out: number[] = [];
		for (let p = a; p <= b; p++) out.push(p);
		return out;
	}

	/** Is a page rectangle (unrotated points) at least partly on screen? */
	onScreen(page: number, r: Rect): boolean {
		const c = this.clientRect(page, r);
		if (!c) return false;
		const b = this.scroller.getBoundingClientRect();
		return c.right > b.left && c.left < b.right && c.bottom > b.top && c.top < b.bottom;
	}

	/** Show a document. Sizes come from the worker (or the documents store cache). */
	load(hash: string, sizes: PageSize[], pos?: Position, zoom?: number) {
		this.clear();
		this.loadT0 = performance.now();
		this.stats.firstSharpMs = 0;
		performance.mark('vimpdf:load');
		this.hash = hash;
		this.rawSizes = sizes;
		this.rotation = 0;
		this.sizes = sizes;
		this.grid = false;
		this.focus = pos?.page ?? 0;
		this.vw = this.scroller.clientWidth;
		this.vh = this.scroller.clientHeight;
		if (zoom && zoom > 0) {
			this.zoom = zoom;
			this.fit = 'none';
		} else {
			this.fit = 'width';
			this.zoom = fitWidthZoom(this.sizes, pos?.page ?? 0, this.vw, this.prefs.gap);
		}
		this.relayout();
		this.goto(pos ?? { page: 0, x: 0, y: 0 });
		// Request the visible pages now (not next frame) so they're queued ahead of the
		// background previews.
		this.update();
		this.queuePreviews();
	}

	clear() {
		for (const s of this.slots.values()) s.el.remove();
		this.slots.clear();
		this.cache.clear();
		this.previews.clear();
		this.margins.clear();
		this.pool.bump();
		this.inflight.clear();
		this.hash = '';
		this.sizes = [];
		this.layout = null;
		this.spacer.style.height = '0px';
		this.spacer.style.width = '0px';
	}

	private relayout() {
		const cols = this.grid ? Math.max(2, gridColumns(this.sizes, this.zoom, this.prefs.gap, this.vw)) : 1;
		this.layout = computeLayout(this.sizes, this.zoom, this.prefs.gap, this.vw, cols);
		this.factor = scrollScale(this.layout.totalHeight);
		this.spacer.style.height = `${this.layout.totalHeight / this.factor}px`;
		this.spacer.style.width = `${this.layout.totalWidth}px`;
		for (const s of this.slots.values()) this.placeSlot(s);
	}

	// ---------------------------------------------------------------- positions

	/** Top of the viewport in layout coordinates (differs from scrollTop past the height cap). */
	get top() {
		return this.scroller.scrollTop * this.factor;
	}

	private setTop(v: number) {
		const max = (this.layout?.totalHeight ?? 0) - this.vh;
		this.scroller.scrollTop = Math.max(0, Math.min(v, max)) / this.factor;
	}

	get position(): Position {
		if (!this.layout) return { page: 0, x: 0, y: 0 };
		return positionFromScroll(this.layout, this.top, this.scroller.scrollLeft, this.vw);
	}

	/** The page at the centre of the viewport (the outlined page in the grid). */
	get currentPage(): number {
		if (!this.layout) return 0;
		if (this.grid) return this.focus;
		return pageAt(this.layout, this.top + this.vh / 2);
	}

	goto(p: Position) {
		if (!this.layout) return;
		if (this.grid) this.focus = Math.max(0, Math.min(p.page, this.pageCount - 1));
		const { top, left } = scrollFromPosition(this.layout, p, this.vw);
		this.setTop(top);
		this.scroller.scrollLeft = left;
		this.schedule();
	}

	gotoPage(page: number, where: 'top' | 'bottom' = 'top') {
		if (!this.layout) return;
		const p = Math.max(0, Math.min(page, this.pageCount - 1));
		const l = this.layout;
		if (this.grid) {
			this.setFocus(p);
			return;
		}
		const y = where === 'top' ? l.tops[p] - l.gap : l.tops[p] + l.heights[p] - this.vh + l.gap;
		this.setTop(y);
		this.schedule();
	}

	scrollBy(dy: number, dx = 0) {
		this.setTop(this.top + dy);
		if (dx) this.scroller.scrollLeft += dx;
		this.schedule();
	}

	screen(n: number, ratio = 0.9) {
		this.scrollBy(n * this.vh * ratio);
	}

	nextPage(n: number) {
		this.gotoPage(this.currentPage + n);
	}

	// ---------------------------------------------------------------- grid

	/**
	 * Turn the grid on or off. On keeps the zoom if two pages already fit (else uses the
	 * grid_columns pref, or `cols` when given). Off returns to one column at fit width, at
	 * the focused page.
	 */
	setGrid(on: boolean, cols?: number) {
		if (!this.layout || (on === this.grid && !cols)) return;
		clearTimeout(this.zoomTimer);
		if (this.gesture) this.commitZoom();
		const page = this.currentPage;
		this.grid = on;
		this.focus = page;
		if (on) {
			const fits = gridColumns(this.sizes, this.zoom, this.prefs.gap, this.vw);
			if (cols) this.zoom = gridZoom(this.sizes, Math.max(2, cols), this.prefs.gap, this.vw);
			else if (fits < 2) this.zoom = gridZoom(this.sizes, this.prefs.gridColumns, this.prefs.gap, this.vw);
			this.fit = 'none';
		} else {
			this.fit = 'width';
			this.zoom = fitWidthZoom(this.sizes, page, this.vw, this.prefs.gap);
		}
		this.pool.bump(isPreview);
		this.relayout();
		if (on) this.revealPage(page, true);
		else this.gotoPage(page);
		this.settleT0 = performance.now();
		this.update();
	}

	/** Move the grid's outline by a number of pages (a row is `cols` pages). */
	moveFocus(delta: number) {
		const l = this.layout;
		if (!l || !this.grid) return;
		const [va, vb] = visibleRange(l, this.top, this.top + this.vh);
		// After scrolling with the mouse the outline may be off screen: start from the view.
		const from = this.focus < va || this.focus > vb ? va : this.focus;
		this.setFocus(from + delta);
	}

	get cols() {
		return this.layout?.cols ?? 1;
	}

	/** Outline a page in the grid and bring it into view. */
	setFocus(p: number) {
		const old = this.focus;
		this.focus = Math.max(0, Math.min(p, this.pageCount - 1));
		this.slots.get(old)?.el.classList.remove('vp-focus');
		this.slots.get(this.focus)?.el.classList.add('vp-focus');
		this.revealPage(this.focus, false);
		this.onChange?.(this.snapshot());
	}

	/** Scroll so a page's row is in view (centred if asked, else the least movement). */
	private revealPage(p: number, center: boolean) {
		const l = this.layout!;
		const row = Math.floor(p / l.cols);
		const y0 = l.rowTops[row];
		const y1 = y0 + l.rowHeights[row];
		if (center) this.setTop(y0 - (this.vh - (y1 - y0)) / 2);
		else if (y0 < this.top + l.gap) this.setTop(y0 - l.gap);
		else if (y1 > this.top + this.vh - l.gap) this.setTop(y1 - this.vh + l.gap);
		this.schedule();
	}

	// ---------------------------------------------------------------- page coordinates

	/** The page point under a client (mouse) position, or null between pages. */
	pointAt(clientX: number, clientY: number): PagePoint | null {
		const l = this.layout;
		if (!l || this.gesture) return null;
		const r = this.scroller.getBoundingClientRect();
		const x = clientX - r.left + this.scroller.scrollLeft;
		const y = clientY - r.top + this.top;
		const p = pageAtPoint(l, x, y);
		if (p < 0) return null;
		const [ux, uy] = unrotatePoint((x - l.lefts[p]) / l.zoom, (y - l.tops[p]) / l.zoom, this.rawSizes[p], this.rotation);
		return { page: p, x: ux, y: uy };
	}

	/** A page rectangle (unrotated points) in client coordinates. */
	clientRect(page: number, r: Rect): DOMRect | null {
		const l = this.layout;
		if (!l || page < 0 || page >= this.pageCount) return null;
		const rr = rotateRect(r, this.rawSizes[page], this.rotation);
		const b = this.scroller.getBoundingClientRect();
		const x = b.left + l.lefts[page] + rr[0] * l.zoom - this.scroller.scrollLeft;
		const y = b.top + l.tops[page] + rr[1] * l.zoom - this.top;
		return new DOMRect(x, y, (rr[2] - rr[0]) * l.zoom, (rr[3] - rr[1]) * l.zoom);
	}

	/** Bring a page rectangle into view: centred vertically if it is off screen. */
	reveal(page: number, r: Rect) {
		const l = this.layout;
		if (!l) return;
		if (this.grid) return this.setFocus(page);
		const rr = rotateRect(r, this.rawSizes[page], this.rotation);
		const y0 = l.tops[page] + rr[1] * l.zoom;
		const y1 = l.tops[page] + rr[3] * l.zoom;
		const margin = Math.min(80, this.vh / 4);
		if (y0 < this.top + margin || y1 > this.top + this.vh - margin) this.setTop((y0 + y1) / 2 - this.vh / 2);
		const x0 = l.lefts[page] + rr[0] * l.zoom;
		const x1 = l.lefts[page] + rr[2] * l.zoom;
		const sl = this.scroller.scrollLeft;
		if (x0 < sl || x1 > sl + this.vw) this.scroller.scrollLeft = (x0 + x1) / 2 - this.vw / 2;
		this.schedule();
	}

	/** Redraw the overlays (all visible pages, or the ones listed). */
	refreshMarks(pages?: Iterable<number>) {
		if (pages) {
			for (const p of pages) {
				const s = this.slots.get(p);
				if (s) this.drawMarks(s);
			}
		} else for (const s of this.slots.values()) this.drawMarks(s);
	}

	private drawMarks(s: Slot) {
		const marks = this.marksFor?.(s.page) ?? [];
		if (!marks.length) {
			s.marks?.replaceChildren();
		} else {
			if (!s.marks) {
				s.marks = document.createElement('div');
				s.marks.className = 'vp-marks';
				s.el.append(s.marks);
			}
			const sz = this.sizes[s.page];
			const raw = this.rawSizes[s.page];
			const frag = document.createDocumentFragment();
			for (const m of marks) {
				const rr = rotateRect(m.r, raw, this.rotation);
				const d = document.createElement('div');
				d.className = m.cls;
				d.style.left = `${(rr[0] / sz.w) * 100}%`;
				d.style.top = `${(rr[1] / sz.h) * 100}%`;
				d.style.width = `${((rr[2] - rr[0]) / sz.w) * 100}%`;
				d.style.height = `${((rr[3] - rr[1]) / sz.h) * 100}%`;
				if (m.color) d.style.setProperty('--mark', m.color);
				if (m.label) d.dataset.label = m.label;
				frag.append(d);
			}
			s.marks.replaceChildren(frag);
		}
		const badge = this.badgeFor?.(s.page) ?? '';
		if (badge) {
			if (!s.badge) {
				s.badge = document.createElement('div');
				s.badge.className = 'vp-badge';
				s.el.append(s.badge);
			}
			s.badge.textContent = badge;
		} else if (s.badge) {
			s.badge.remove();
			s.badge = null;
		}
	}

	pageTop() {
		this.gotoPage(this.currentPage, 'top');
	}

	pageBottom() {
		this.gotoPage(this.currentPage, 'bottom');
	}

	/** Align the viewport with the page's left or right edge (or its text, when smart). */
	horizontal(side: 'left' | 'right', smart: boolean) {
		const l = this.layout;
		if (!l) return;
		const p = this.currentPage;
		const m = smart ? this.margins.get(p) : null;
		const x0 = l.lefts[p] + (m ? m[0] * l.zoom : 0);
		const x1 = l.lefts[p] + (m ? m[2] * l.zoom : l.widths[p]);
		this.scroller.scrollLeft = side === 'left' ? x0 - l.gap : x1 - this.vw + l.gap;
		this.schedule();
	}

	// ---------------------------------------------------------------- zoom

	/** Zoom anchored at a viewport point. GPU-scales existing bitmaps until input stops. */
	zoomTo(z: number, anchor?: { x: number; y: number }) {
		if (!this.layout) return;
		const target = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
		const ax = anchor?.x ?? this.vw / 2;
		const ay = anchor?.y ?? this.vh / 2;
		if (!this.gesture) {
			this.gesture = { zoom: this.zoom, top: this.top, left: this.scroller.scrollLeft, ax, ay };
			const ox = this.gesture.left + ax;
			const oy = this.scroller.scrollTop + ay;
			this.layer.style.transformOrigin = `${ox}px ${oy}px`;
		}
		this.fit = 'none';
		this.pendingZoom = target;
		this.layer.style.transform = `scale(${target / this.gesture.zoom})`;
		this.pool.touch();
		clearTimeout(this.zoomTimer);
		this.zoomTimer = window.setTimeout(() => this.commitZoom(), this.prefs.zoomSettleMs);
		this.onChange?.(this.snapshot(target));
	}

	zoomBy(factor: number, anchor?: { x: number; y: number }) {
		this.zoomTo((this.gesture ? this.pendingZoom : this.zoom) * factor, anchor);
	}

	/** Apply a zoom immediately, keeping the anchor point fixed, in a single frame. */
	private commitZoom() {
		const g = this.gesture;
		if (!g || !this.layout) return;
		this.gesture = null;
		const old = this.layout;
		const anchorTop = g.top + g.ay;
		const hit = pageAtPoint(old, g.left + g.ax, anchorTop);
		const page = hit >= 0 ? hit : pageAt(old, anchorTop);
		const yPts = (anchorTop - old.rowTops[Math.floor(page / old.cols)]) / old.zoom;
		const xPts = (g.left + g.ax - old.lefts[page]) / old.zoom;
		this.applyZoom(this.pendingZoom, page, xPts, yPts, g.ax, g.ay, true);
	}

	private applyZoom(z: number, page: number, xPts: number, yPts: number, ax: number, ay: number, auto = false) {
		const old = this.zoom;
		this.zoom = z;
		this.layer.style.transform = '';
		this.pool.bump(isPreview);
		if (auto && this.prefs.tileOnZoomOut) {
			// Zooming out until two pages fit switches to the grid; zooming back in leaves it.
			const fits = gridColumns(this.sizes, z, this.prefs.gap, this.vw);
			if (!this.grid && z < old && fits >= 2) {
				this.grid = true;
				this.focus = page;
			} else if (this.grid && z > old && fits < 2) {
				this.grid = false;
				page = this.focus;
				yPts = 0;
				ay = 0;
			}
		}
		this.relayout();
		const l = this.layout!;
		if (l.cols > 1) {
			// Keep the anchor's row under the anchor.
			const row = Math.floor(page / l.cols);
			this.setTop(l.rowTops[row] + yPts * z - ay);
		} else {
			this.setTop(l.tops[page] + yPts * z - ay);
			this.scroller.scrollLeft = l.lefts[page] + xPts * z - ax;
		}
		// Time to sharp counts from the commit (a zoom need not move scrollTop).
		this.settleT0 = performance.now();
		this.update();
	}

	/** Set zoom without a gesture, keeping the viewport's centre fixed. */
	setZoom(z: number, mode: 'width' | 'height' | 'none' = 'none') {
		const l = this.layout;
		if (!l) return;
		clearTimeout(this.zoomTimer);
		if (this.gesture) this.commitZoom();
		this.fit = mode;
		const ay = this.vh / 2;
		const page = this.grid ? this.focus : pageAt(l, this.top + ay);
		const yPts = (this.top + ay - l.rowTops[Math.floor(page / l.cols)]) / l.zoom;
		const xPts = (this.scroller.scrollLeft + this.vw / 2 - l.lefts[page]) / l.zoom;
		this.applyZoom(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z)), page, xPts, yPts, this.vw / 2, ay);
	}

	fitWidth(smart = false) {
		const p = this.currentPage;
		const m = smart ? this.margins.get(p) : null;
		if (m) {
			const w = m[2] - m[0];
			this.setZoom((this.vw - 2 * this.prefs.gap) / Math.max(w, 1), 'none');
			this.horizontal('left', true);
		} else {
			this.setZoom(fitWidthZoom(this.sizes, p, this.vw, this.prefs.gap), 'width');
		}
	}

	fitHeight(smart = false) {
		const p = this.currentPage;
		const m = smart ? this.margins.get(p) : null;
		const z = m
			? (this.vh - 2 * this.prefs.gap) / Math.max(m[3] - m[1], 1)
			: fitHeightZoom(this.sizes, p, this.vh, this.prefs.gap);
		this.setZoom(z, smart ? 'none' : 'height');
		this.gotoPage(p);
	}

	rotate(delta: number) {
		const page = this.currentPage;
		this.rotation = (((this.rotation + delta) % 360) + 360) % 360;
		this.sizes = rotateSizes(this.rawSizes, this.rotation);
		this.margins.clear();
		this.pool.bump();
		this.inflight.clear();
		this.previews.clear();
		this.relayout();
		this.gotoPage(page);
		this.queuePreviews();
	}

	snapshot(zoom = this.zoom): ViewerSnapshot {
		return { page: this.currentPage, pageCount: this.pageCount, zoom, rotation: this.rotation, grid: this.grid, cols: this.cols };
	}

	// ---------------------------------------------------------------- events

	private onScroll = () => {
		const now = performance.now();
		const top = this.top;
		const dt = now - this.lastScroll.t;
		if (dt > 0) {
			const v = Math.abs(top - this.lastScroll.top) / dt; // px per ms
			// Smooth the estimate so one big jump doesn't count as sustained fast scrolling.
			this.speed = dt > 200 ? v : this.speed * 0.6 + v * 0.4;
			if (top !== this.lastScroll.top) this.direction = top > this.lastScroll.top ? 1 : -1;
		}
		this.lastScroll = { t: now, top };
		this.pool.touch();
		clearTimeout(this.upgradeTimer);
		this.upgradeTimer = window.setTimeout(() => {
			this.speed = 0;
			this.settleT0 = performance.now() - this.prefs.upgradeDelayMs;
			this.update();
			this.onScrollSettled?.();
		}, this.prefs.upgradeDelayMs);
		this.schedule();
	};

	private onWheel = (e: WheelEvent) => {
		if (!e.ctrlKey) return;
		// Ctrl+wheel (and trackpad pinch) zooms at the cursor instead of the page.
		e.preventDefault();
		const r = this.scroller.getBoundingClientRect();
		this.zoomBy(Math.exp(-e.deltaY * 0.002), { x: e.clientX - r.left, y: e.clientY - r.top });
	};

	private onResize() {
		const w = this.scroller.clientWidth;
		const h = this.scroller.clientHeight;
		if (w === this.vw && h === this.vh) return;
		const pos = this.position;
		this.vw = w;
		this.vh = h;
		if (!this.layout) return;
		if (this.fit === 'width') this.zoom = fitWidthZoom(this.sizes, pos.page, w, this.prefs.gap);
		else if (this.fit === 'height') this.zoom = fitHeightZoom(this.sizes, pos.page, h, this.prefs.gap);
		this.pool.bump(isPreview);
		// A resize (a scroll bar appearing, too) keeps the grid's outline where it was.
		const focus = this.focus;
		this.relayout();
		this.goto(pos);
		this.focus = focus;
		this.slots.forEach((s) => this.placeSlot(s));
	}

	private schedule() {
		if (!this.raf) this.raf = requestAnimationFrame(() => this.update());
	}

	// ---------------------------------------------------------------- rendering

	private fast() {
		return this.speed > (this.prefs.fastScrollSpeed * this.vh) / 1000;
	}

	private previewKey(p: number) {
		return `${this.hash}|p|${p}|${this.rotation}`;
	}

	private screenScale() {
		return Math.round(this.zoom * this.dpr * 1000) / 1000;
	}

	private screenKey(p: number) {
		return `${this.hash}|s|${p}|${this.rotation}|${this.screenScale()}`;
	}

	/** Past fit-width (or for very large renders), pages are drawn in tiles. */
	private tiled(p: number) {
		const l = this.layout!;
		const w = l.widths[p] * this.dpr;
		const h = l.heights[p] * this.dpr;
		return w > this.vw * this.dpr * 1.15 || w * h > 16_000_000;
	}

	private update() {
		this.raf = 0;
		const l = this.layout;
		if (!l || !this.hash) return;
		this.dpr = window.devicePixelRatio || 1;
		const top = this.top;
		const [va, vb] = visibleRange(l, top, top + this.vh);
		// The grid shows many pages per screen: keep fewer screens of slots around it.
		const around = l.cols > 1 ? 1 : 2;
		const [na, nb] = visibleRange(l, top - around * this.vh, top + (around + 1) * this.vh);
		// Grid cells no bigger than a preview are filled from previews only.
		const previewOnly = this.zoom <= this.prefs.previewScale * 1.05;
		const fast = this.fast() || previewOnly;
		const keep = new Set<number>();
		for (let p = na; p <= nb; p++) keep.add(p);
		for (const [p, s] of this.slots) {
			if (!keep.has(p)) {
				s.el.remove();
				this.slots.delete(p);
			}
		}
		const wanted = new Set<string>();
		for (let p = na; p <= nb; p++) {
			let s = this.slots.get(p);
			if (!s) s = this.makeSlot(p);
			else if (this.factor > 1) this.placeSlot(s);
			const visible = p >= va && p <= vb;
			const ahead = this.direction > 0 ? p > vb : p < va;
			const dist = visible ? 0 : Math.min(Math.abs(p - va), Math.abs(p - vb));
			const prio = visible ? Prio.Visible : ahead ? Prio.Ahead : Prio.Near;
			this.drawBest(s);
			// Always want a preview: it's what fills a page during fast scrolling.
			const pk = this.previewKey(p);
			if (!this.previews.has(pk)) this.requestPreview(p, prio, dist);
			if (fast) continue;
			if (this.tiled(p)) {
				if (visible) this.updateTiles(s, wanted);
				else this.dropTiles(s);
			} else {
				this.dropTiles(s);
				const sk = this.screenKey(p);
				wanted.add(sk);
				if (s.baseKey !== sk && !this.cache.has(sk)) this.request(sk, p, { scale: this.screenScale() }, prio, dist);
			}
		}
		this.pool.prune((k) => wanted.has(k) || isPreview(k));
		this.trackBlank(va, vb);
		this.onChange?.(this.snapshot());
	}

	/** Visible pages, and how many show an image (any tier). For benchmarks and tests. */
	visiblePainted(): { visible: number; painted: number } {
		const l = this.layout;
		if (!l) return { visible: 0, painted: 0 };
		const [va, vb] = visibleRange(l, this.top, this.top + this.vh);
		let painted = 0;
		for (let p = va; p <= vb; p++) {
			const s = this.slots.get(p);
			if (s && (s.baseQuality > 0 || s.tiles.size > 0)) painted++;
		}
		return { visible: vb - va + 1, painted };
	}

	/** True when visible pages show previews by design (small grid cells). */
	private get previewOnly() {
		return this.zoom <= this.prefs.previewScale * 1.05;
	}

	private makeSlot(p: number): Slot {
		const el = document.createElement('div');
		el.className = 'vp-page';
		el.dataset.page = String(p + 1);
		const base = document.createElement('canvas');
		base.className = 'vp-base';
		el.append(base);
		const s: Slot = { page: p, el, base, baseKey: null, baseQuality: 0, tiles: new Map(), marks: null, badge: null };
		if (this.grid && p === this.focus) el.classList.add('vp-focus');
		this.placeSlot(s);
		this.layer.append(el);
		this.slots.set(p, s);
		this.drawMarks(s);
		return s;
	}

	private placeSlot(s: Slot) {
		const l = this.layout!;
		const p = s.page;
		// Past the height cap, slots are positioned relative to the scaled scroll position.
		const shift = this.factor > 1 ? this.top - this.scroller.scrollTop : 0;
		s.el.style.top = `${l.tops[p] - shift}px`;
		s.el.style.left = `${l.lefts[p]}px`;
		s.el.style.width = `${l.widths[p]}px`;
		s.el.style.height = `${l.heights[p]}px`;
		s.el.classList.toggle('vp-focus', this.grid && p === this.focus);
	}

	private drawBest(s: Slot) {
		const sk = this.screenKey(s.page);
		const screen = this.tiled(s.page) ? undefined : this.cache.get(sk);
		if (screen) {
			if (s.baseKey !== sk) this.paint(s, sk, screen, 2);
			return;
		}
		if (s.baseQuality === 2 && s.baseKey && !this.tiled(s.page)) return; // keep a stale sharp page while re-rendering
		const pk = this.previewKey(s.page);
		const prev = this.previews.get(pk);
		if (prev && s.baseKey !== pk && (s.baseQuality < 2 || this.tiled(s.page))) this.paint(s, pk, prev, 1);
	}

	private trackBlank(va: number, vb: number) {
		const now = performance.now();
		for (const p of [...this.blankSince.keys()]) if (p < va || p > vb) this.blankSince.delete(p);
		for (let p = va; p <= vb; p++) {
			const s = this.slots.get(p);
			if (s && s.baseQuality === 0 && !this.blankSince.has(p)) this.blankSince.set(p, now);
		}
	}

	/** After a paint: close blank intervals and detect "all visible pages sharp". */
	private afterPaint(s: Slot) {
		const t0 = this.blankSince.get(s.page);
		if (t0 !== undefined) {
			this.stats.maxBlankMs = Math.max(this.stats.maxBlankMs, performance.now() - t0);
			this.blankSince.delete(s.page);
		}
		if (!this.layout) return;
		if (s.baseQuality < 2 && !this.previewOnly) return;
		if (!this.stats.firstSharpMs && this.loadT0 && s.baseQuality === 2) {
			this.stats.firstSharpMs = performance.now() - this.loadT0;
			performance.mark('vimpdf:first-sharp');
			this.onFirstSharp?.();
		}
		if (this.settleT0) {
			const [va, vb] = visibleRange(this.layout, this.top, this.top + this.vh);
			for (let p = va; p <= vb; p++) {
				const v = this.slots.get(p);
				if (!v || (v.baseQuality < (this.previewOnly ? 1 : 2) && !this.tiled(p))) return;
			}
			this.stats.settleMs = performance.now() - this.settleT0;
			this.settleT0 = 0;
		}
	}

	private paint(s: Slot, key: string, b: ImageBitmap, quality: number) {
		const c = s.base;
		if (c.width !== b.width || c.height !== b.height) {
			c.width = b.width;
			c.height = b.height;
		}
		c.getContext('2d', { alpha: false })!.drawImage(b, 0, 0);
		s.baseKey = key;
		s.baseQuality = quality;
		this.afterPaint(s);
	}

	private requestPreview(p: number, prio: number, dist: number) {
		this.request(this.previewKey(p), p, { scale: this.prefs.previewScale * this.dpr }, prio, dist);
	}

	/** Submit a render once; repeated calls only raise its priority. */
	private request(
		key: string,
		p: number,
		r: { scale: number; tile?: { x: number; y: number; w: number; h: number } },
		prio: number,
		dist: number,
	) {
		if (this.inflight.has(key)) {
			// Queued: raise its priority. Running in a worker: nothing to do.
			this.pool.reprioritize(key, prio, dist);
			return;
		}
		const token = ++this.reqSeq;
		this.inflight.set(key, token);
		const hash = this.hash;
		void this.pool.render(key, hash, { page: p, rotation: this.rotation, ...r }, prio, dist, isPreview(key)).then((res) => {
			if (this.inflight.get(key) === token) this.inflight.delete(key);
			if (!res) return;
			const b = res.bitmap;
			if (hash !== this.hash) return b.close();
			if (isPreview(key)) {
				this.previews.set(key, b);
				this.setMargins(p, res.box);
			} else {
				this.cache.set(key, b, (k) => this.isOnScreen(k));
			}
			const s = this.slots.get(p);
			if (!s) return;
			if (r.tile) {
				if (!s.tiles.has(key) && this.tiled(p) && key.includes(`|${this.screenScale()}|`)) this.addTile(s, key, r.tile, b);
			} else this.drawBest(s);
		});
	}

	private isOnScreen(key: string) {
		for (const s of this.slots.values()) if (s.baseKey === key || s.tiles.has(key)) return true;
		return false;
	}

	private updateTiles(s: Slot, wanted: Set<string>) {
		const l = this.layout!;
		const p = s.page;
		const scale = this.screenScale();
		const fullW = Math.round(l.widths[p] * this.dpr);
		const fullH = Math.round(l.heights[p] * this.dpr);
		const ts = this.prefs.tileSize;
		// Visible part of the page, in device px of the full render, plus one tile of margin.
		const shift = this.factor > 1 ? this.top - this.scroller.scrollTop : 0;
		const pageTop = l.tops[p] - shift - this.scroller.scrollTop;
		const pageLeft = l.lefts[p] - this.scroller.scrollLeft;
		const region = {
			x0: (-pageLeft) * this.dpr - ts,
			y0: (-pageTop) * this.dpr - ts,
			x1: (this.vw - pageLeft) * this.dpr + ts,
			y1: (this.vh - pageTop) * this.dpr + ts,
		};
		const tiles = tilesFor(region, fullW, fullH, ts);
		const live = new Set<string>();
		for (const t of tiles) {
			const key = `${this.hash}|t|${p}|${this.rotation}|${scale}|${t.x},${t.y}`;
			live.add(key);
			wanted.add(key);
			if (s.tiles.has(key)) continue;
			const cached = this.cache.get(key);
			if (cached) {
				this.addTile(s, key, t, cached);
				continue;
			}
			this.request(key, p, { scale, tile: t }, Prio.Visible, 0);
		}
		for (const [k, c] of s.tiles) {
			if (!live.has(k)) {
				c.remove();
				s.tiles.delete(k);
			}
		}
	}

	private addTile(s: Slot, key: string, t: { x: number; y: number; w: number; h: number }, b: ImageBitmap) {
		const c = document.createElement('canvas');
		c.className = 'vp-tile';
		c.width = b.width;
		c.height = b.height;
		c.style.left = `${t.x / this.dpr}px`;
		c.style.top = `${t.y / this.dpr}px`;
		c.style.width = `${t.w / this.dpr}px`;
		c.style.height = `${t.h / this.dpr}px`;
		c.getContext('2d', { alpha: false })!.drawImage(b, 0, 0);
		s.el.append(c);
		s.tiles.set(key, c);
	}

	private dropTiles(s: Slot) {
		for (const c of s.tiles.values()) c.remove();
		s.tiles.clear();
	}

	/** Generate previews for the whole document at the lowest priority, nearest first. */
	private queuePreviews() {
		const cur = this.position.page;
		for (let p = 0; p < this.pageCount; p++) this.requestPreview(p, Prio.Background, Math.abs(p - cur));
	}

	/** Content box from a preview (measured by the worker), in points: for the smart fit commands. */
	private setMargins(p: number, box: Box | null | undefined) {
		if (box === undefined) return;
		if (!box) return this.margins.set(p, null);
		const k = this.prefs.previewScale * this.dpr;
		const pad = 4; // points
		const s = this.sizes[p];
		this.margins.set(p, [
			Math.max(0, box[0] / k - pad),
			Math.max(0, box[1] / k - pad),
			Math.min(s.w, box[2] / k + pad),
			Math.min(s.h, box[3] / k + pad),
		]);
	}

	destroy() {
		this.resizeObs.disconnect();
		this.clear();
		this.scroller.remove();
	}
}
