// Highlights (types a-z, each with a colour) and bookmarks (text at a position).
// Stored per document hash, so they follow a file that is renamed or moved.
import {
	addBookmark,
	addHighlight,
	deleteBookmark,
	deleteHighlight,
	listBookmarks,
	listHighlights,
	putHighlight,
	type BookmarkRecord,
	type HighlightRecord,
	type TextSpan,
} from '../storage/db';
import { parseColor, type Prefs } from '../keys/config';
import type { PageTextCache } from '../text/page-cache';
import { unique } from '../util';
import { rangeRects, rangeText } from '../text/rects';
import type { Position } from '../viewer/layout';
import type { PageMark, PagePoint, Viewer } from '../viewer/viewer';

export interface AnnotationHost {
	hash: string;
	viewer: Viewer | null;
	chars: PageTextCache;
	prefs: Prefs;
	flash(msg: string, ms?: number): void;
}

/** Order by page, then top to bottom. */
const highlightKey = (h: HighlightRecord): [number, number] => [h.rects[0]?.page ?? 0, h.rects[0]?.r[1] ?? 0];
const before = (a: [number, number], b: [number, number]) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

export class Annotations {
	highlights: HighlightRecord[] = $state.raw([]);
	bookmarks: BookmarkRecord[] = $state.raw([]);
	/** The highlight last created, clicked or jumped to (delete_highlight acts on it). */
	current: number | null = $state(null);
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- derived index, not view state
	private byPage = new Map<number, HighlightRecord[]>();

	constructor(private host: AnnotationHost) {}

	async load(hash: string) {
		const [h, b] = await Promise.all([listHighlights(hash), listBookmarks(hash)]);
		if (hash !== this.host.hash) return;
		this.setHighlights(h);
		this.bookmarks = b;
		this.current = null;
		this.host.viewer?.refreshMarks();
	}

	reset() {
		this.setHighlights([]);
		this.bookmarks = [];
		this.current = null;
	}

	private setHighlights(list: HighlightRecord[]) {
		this.highlights = [...list].sort((a, b) => (before(highlightKey(a), highlightKey(b)) ? -1 : 1));
		this.byPage.clear();
		for (const h of this.highlights) {
			for (const p of unique(h.rects.map((r) => r.page))) {
				const l = this.byPage.get(p);
				if (l) l.push(h);
				else this.byPage.set(p, [h]);
			}
		}
	}

	color(type: string): string {
		const key = `highlight_color_${type}` as keyof Prefs;
		const [r, g, b] = parseColor(String(this.host.prefs[key] ?? '1 0.89 0.3'));
		return `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)} / 0.42)`;
	}

	// ---------------------------------------------------------------- highlights

	async addHighlight(spans: TextSpan[], type: string): Promise<HighlightRecord | null> {
		if (!spans.length) return null;
		const rects: HighlightRecord['rects'] = [];
		const parts: string[] = [];
		for (const s of spans) {
			const c = await this.host.chars.get(s.page);
			for (const r of rangeRects(c, s.start, s.end)) rects.push({ page: s.page, r });
			parts.push(rangeText(c, s.start, s.end));
		}
		if (!rects.length) return null;
		const rec: HighlightRecord = { hash: this.host.hash, type, spans, rects, text: parts.join(' ').trim(), created: Date.now() };
		rec.id = await addHighlight(rec);
		this.setHighlights([...this.highlights, rec]);
		this.current = rec.id;
		this.refresh(rec);
		return rec;
	}

	/** Change a highlight's type (its colour). */
	async setType(id: number, type: string) {
		const h = this.highlights.find((x) => x.id === id);
		if (!h) return;
		const rec = { ...h, type };
		await putHighlight(rec);
		this.setHighlights(this.highlights.map((x) => (x.id === id ? rec : x)));
		this.refresh(rec);
	}

	async deleteHighlight(id: number) {
		const h = this.highlights.find((x) => x.id === id);
		if (!h) return;
		await deleteHighlight(id);
		this.setHighlights(this.highlights.filter((x) => x.id !== id));
		if (this.current === id) this.current = null;
		this.refresh(h);
	}

	/** The highlight under a page point. */
	highlightAt(pt: PagePoint): HighlightRecord | null {
		for (const h of this.byPage.get(pt.page) ?? []) {
			for (const { page, r } of h.rects) {
				if (page === pt.page && pt.x >= r[0] - 1 && pt.x <= r[2] + 1 && pt.y >= r[1] - 1 && pt.y <= r[3] + 1) return h;
			}
		}
		return null;
	}

	select(h: HighlightRecord | null) {
		const old = this.highlights.find((x) => x.id === this.current);
		this.current = h?.id ?? null;
		if (old) this.refresh(old);
		if (h) this.refresh(h);
	}

	/** Next/previous highlight from the current position (optionally of one type). */
	step(dir: 1 | -1, type?: string): HighlightRecord | null {
		const v = this.host.viewer;
		if (!v) return null;
		const list = type ? this.highlights.filter((h) => h.type === type) : this.highlights;
		if (!list.length) return null;
		const cur = this.highlights.find((h) => h.id === this.current);
		// From the current highlight if it is on screen, else from the reading position.
		const pos = v.position;
		const here: [number, number] = cur && Math.abs((cur.rects[0]?.page ?? 0) - pos.page) <= 1 ? highlightKey(cur) : [pos.page, pos.y + 1];
		const found =
			dir > 0
				? list.find((h) => before(here, highlightKey(h)))
				: [...list].reverse().find((h) => before(highlightKey(h), here));
		return found ?? (dir > 0 ? list[0] : list[list.length - 1]);
	}

	reveal(h: HighlightRecord) {
		const first = h.rects[0];
		if (!first) return;
		this.select(h);
		this.host.viewer?.reveal(first.page, first.r);
	}

	private refresh(h: HighlightRecord) {
		this.host.viewer?.refreshMarks(unique(h.rects.map((r) => r.page)));
	}

	// ---------------------------------------------------------------- bookmarks

	async addBookmark(text: string, position: Position) {
		const rec: BookmarkRecord = { hash: this.host.hash, position, text, created: Date.now() };
		rec.id = await addBookmark(rec);
		this.bookmarks = [...this.bookmarks, rec];
		this.host.viewer?.refreshMarks([position.page]);
		return rec;
	}

	/** The bookmark nearest a position (same page or the closest one). */
	nearestBookmark(position: Position): BookmarkRecord | null {
		let best: BookmarkRecord | null = null;
		let bestD = Infinity;
		for (const b of this.bookmarks) {
			const d = Math.abs(b.position.page - position.page) * 10_000 + Math.abs(b.position.y - position.y);
			if (d < bestD) {
				bestD = d;
				best = b;
			}
		}
		return best;
	}

	async deleteBookmark(id: number) {
		const b = this.bookmarks.find((x) => x.id === id);
		await deleteBookmark(id);
		this.bookmarks = this.bookmarks.filter((x) => x.id !== id);
		if (b) this.host.viewer?.refreshMarks([b.position.page]);
	}

	// ---------------------------------------------------------------- drawing

	marks(page: number): PageMark[] {
		const out: PageMark[] = [];
		for (const h of this.byPage.get(page) ?? []) {
			const cls = h.id === this.current ? 'm-hl m-hl-cur' : 'm-hl';
			const color = this.color(h.type);
			for (const { page: p, r } of h.rects) if (p === page) out.push({ r, cls, color });
		}
		for (const b of this.bookmarks) {
			if (b.position.page !== page) continue;
			const y = Math.max(0, b.position.y);
			out.push({ r: [0, y, 6, y + 24], cls: 'm-bookmark' });
		}
		return out;
	}
}
