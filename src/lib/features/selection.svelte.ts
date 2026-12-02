// Text selection with the mouse (drag, double-click for a word), drawn on the page
// overlay. There is no HTML text layer, so copying goes through the Clipboard API.
import type { TextSpan } from '../storage/db';
import type { PageTextCache } from '../text/page-cache';
import { unique } from '../util';
import { charAt, rangeRects, rangeText, wordAt } from '../text/rects';
import type { PageMark, PagePoint, Viewer } from '../viewer/viewer';

export interface SelectionHost {
	viewer: Viewer | null;
	chars: PageTextCache;
	/** A selection was finished with the mouse (for select-to-highlight). */
	onSelected(): void;
}

interface End {
	page: number;
	index: number;
}

export class Selection {
	/** Selected text, '' when nothing is selected. */
	text = $state('');
	private anchor: End | null = null;
	private focus: End | null = null;
	private dragging = false;
	private moved = false;
	private seq = 0;

	constructor(private host: SelectionHost) {}

	get active() {
		return this.text.length > 0;
	}

	/** The selection as ranges on each page, in reading order. */
	spans(): TextSpan[] {
		const a = this.anchor;
		const f = this.focus;
		if (!a || !f) return [];
		const [s, e] = a.page < f.page || (a.page === f.page && a.index <= f.index) ? [a, f] : [f, a];
		const out: TextSpan[] = [];
		for (let p = s.page; p <= e.page; p++) {
			const len = this.host.chars.peek(p)?.text.length ?? 0;
			const start = p === s.page ? s.index : 0;
			const end = p === e.page ? e.index : len;
			if (end > start) out.push({ page: p, start, end });
		}
		return out;
	}

	clear() {
		const pages = this.pages();
		this.anchor = this.focus = null;
		this.text = '';
		this.host.viewer?.refreshMarks(pages);
	}

	private pages(): number[] {
		if (!this.anchor || !this.focus) return [];
		const a = Math.min(this.anchor.page, this.focus.page);
		const b = Math.max(this.anchor.page, this.focus.page);
		return Array.from({ length: b - a + 1 }, (_, i) => a + i);
	}

	private async end(pt: PagePoint): Promise<End> {
		const c = await this.host.chars.get(pt.page);
		return { page: pt.page, index: charAt(c, pt.x, pt.y) };
	}

	// ---------------------------------------------------------------- mouse

	async down(e: MouseEvent) {
		const v = this.host.viewer;
		if (!v || e.button !== 0 || v.grid) return;
		const pt = v.pointAt(e.clientX, e.clientY);
		const old = this.pages();
		if (!pt) {
			if (this.active) this.clear();
			return;
		}
		const seq = ++this.seq;
		this.dragging = true;
		this.moved = false;
		const at = await this.end(pt);
		if (seq !== this.seq) return;
		if (e.detail >= 2) {
			// Double click: the word under the pointer.
			const c = this.host.chars.peek(pt.page)!;
			const [a, b] = wordAt(c, at.index);
			this.anchor = { page: pt.page, index: a };
			this.focus = { page: pt.page, index: b };
			this.dragging = false;
			this.update(old);
			if (this.active) this.host.onSelected();
			return;
		}
		this.anchor = at;
		this.focus = at;
		this.update(old);
	}

	async move(e: MouseEvent) {
		if (!this.dragging || !(e.buttons & 1)) return;
		const v = this.host.viewer;
		const pt = v?.pointAt(e.clientX, e.clientY);
		if (!pt || !this.anchor) return;
		const seq = ++this.seq;
		const at = await this.end(pt);
		if (seq !== this.seq || !this.dragging) return;
		// Pages between the anchor and the pointer need their text too.
		const lo = Math.min(this.anchor.page, at.page);
		const hi = Math.max(this.anchor.page, at.page);
		await Promise.all(Array.from({ length: hi - lo + 1 }, (_, i) => this.host.chars.get(lo + i)));
		if (seq !== this.seq || !this.dragging) return;
		const old = this.pages();
		this.focus = at;
		this.moved = true;
		this.update(old);
	}

	up() {
		if (!this.dragging) return;
		this.dragging = false;
		if (this.moved && this.active) this.host.onSelected();
		else if (!this.moved) this.clear();
	}

	/** Select a range directly (keyboard selection, tests). */
	async select(spans: TextSpan[]) {
		if (!spans.length) return this.clear();
		const old = this.pages();
		await Promise.all(spans.map((s) => this.host.chars.get(s.page)));
		const first = spans[0];
		const last = spans[spans.length - 1];
		this.anchor = { page: first.page, index: first.start };
		this.focus = { page: last.page, index: last.end };
		this.update(old);
	}

	private update(oldPages: number[]) {
		const parts: string[] = [];
		for (const s of this.spans()) {
			const c = this.host.chars.peek(s.page);
			if (c) parts.push(rangeText(c, s.start, s.end));
		}
		this.text = parts.filter(Boolean).join(' ');
		this.host.viewer?.refreshMarks(unique([...oldPages, ...this.pages()]));
	}

	marks(page: number): PageMark[] {
		if (!this.anchor) return [];
		const out: PageMark[] = [];
		for (const s of this.spans()) {
			if (s.page !== page) continue;
			const c = this.host.chars.peek(page);
			if (c) for (const r of rangeRects(c, s.start, s.end)) out.push({ r, cls: 'm-sel' });
		}
		return out;
	}

	/** Copy the selection to the clipboard. Returns false when nothing is selected. */
	async copy(): Promise<boolean> {
		if (!this.text) return false;
		await navigator.clipboard.writeText(this.text);
		return true;
	}
}
