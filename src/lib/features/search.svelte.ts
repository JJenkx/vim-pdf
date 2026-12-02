// In-document search: / (plain), regex_search, chapter_search, and n / N through the
// matches. Incremental: every keystroke searches again and shows the nearest match after
// where the search started. Enter keeps the matches; Escape returns to the start.
import { firstAfter, type Hit } from '../text/doctext';
import { rangeRects } from '../text/rects';
import type { PageTextCache } from '../text/page-cache';
import type { PageMark, Viewer } from '../viewer/viewer';
import type { Position } from '../viewer/layout';
import type { TextClient } from '../workers/text-client';

export interface SearchHost {
	viewer: Viewer | null;
	/** The text worker, told about the open document now if it was waiting for the first sharp page. */
	textNow(): TextClient | null;
	/** Typing pauses background rendering, like scrolling does. */
	pool: { touch(): void } | null;
	chars: PageTextCache;
	recordJump(): void;
	flash(msg: string, ms?: number): void;
}

export type SearchKind = 'plain' | 'regex' | 'chapter';

export class Search {
	query = $state('');
	kind: SearchKind = $state('plain');
	count = $state(0);
	index = $state(-1);
	complete = $state(true);
	error = $state('');
	/** Pages searched so far, while the document's text is still being extracted. */
	scope: [number, number] | null = $state.raw(null);

	private hits: Hit[] = [];
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- not view state
	private perPage = new Map<number, number[]>();
	private handle: { cancel: () => void } | null = null;
	private origin: Position | null = null;
	private originPage = 0;
	private t0 = 0;
	/** Escape hides the matches; n and N bring them back. */
	private hidden = false;

	constructor(private host: SearchHost) {}

	get active() {
		return this.count > 0;
	}

	/** Text for the status bar: "3/57", "No matches", an error. */
	get status(): string {
		if (this.error) return this.error;
		if (!this.query) return '';
		if (this.count) return `${this.index + 1}/${this.count}${this.complete ? '' : '+'}`;
		return this.complete ? 'No matches' : 'Searching…';
	}

	/** A new search session: remember where it started (for Escape and the first match). */
	begin(kind: SearchKind) {
		const v = this.host.viewer;
		this.kind = kind;
		this.origin = v?.position ?? null;
		this.originPage = v?.currentPage ?? 0;
		this.scope = null;
		if (kind === 'chapter') this.scope = this.chapterRange?.() ?? null;
	}

	/** Set by the app: the current chapter's page range, for chapter_search. */
	chapterRange?: () => [number, number] | null;

	/** Search (again) as the query changes. */
	run(query: string) {
		this.handle?.cancel();
		this.handle = null;
		this.query = query;
		this.host.pool?.touch();
		this.hidden = false;
		this.error = '';
		this.setHits([]);
		this.index = -1;
		const text = query ? this.host.textNow() : null;
		if (!query || !text) {
			this.complete = true;
			this.host.viewer?.refreshMarks();
			return;
		}
		this.complete = false;
		this.t0 = performance.now();
		const range = this.kind === 'chapter' && this.scope ? { from: this.scope[0], to: this.scope[1] } : {};
		const h = text.search(query, { regex: this.kind === 'regex', ...range, near: this.originPage }, (hits, complete) => {
			if (this.handle !== h) return;
			const cur = this.index >= 0 ? this.hits[this.index] : null;
			this.setHits(hits);
			this.complete = complete;
			if (cur) {
				// Keep the same match selected as more pages are searched.
				const i = hits.findIndex((x) => x.page === cur.page && x.start === cur.start);
				this.index = i >= 0 ? i : firstAfter(hits, cur.page, cur.start);
				this.host.viewer?.refreshMarks();
			} else if (hits.length) {
				performance.measure('vimpdf:search-first', { start: this.t0 });
				this.index = firstAfter(hits, this.originPage);
				void this.show();
			} else this.host.viewer?.refreshMarks();
		});
		this.handle = h;
		void h.error.then((e) => {
			if (e && this.handle === h) {
				this.error = e;
				this.complete = true;
			}
		});
	}

	/** Enter: keep the matches and record the jump in the history. */
	commit() {
		if (this.origin && this.count) {
			const v = this.host.viewer;
			const here = v?.position;
			if (v && here) {
				v.goto(this.origin);
				this.host.recordJump();
				v.goto(here);
			}
		}
		this.origin = null;
		if (this.query && !this.count && this.complete && !this.error) this.host.flash(`Not found: ${this.query}`);
	}

	/** Escape while typing: back to where the search started, no matches shown. */
	abort() {
		const o = this.origin;
		this.clear();
		if (o) this.host.viewer?.goto(o);
	}

	clear() {
		this.handle?.cancel();
		this.handle = null;
		this.query = '';
		this.error = '';
		this.setHits([]);
		this.index = -1;
		this.complete = true;
		this.origin = null;
		this.host.viewer?.refreshMarks();
	}

	/** Escape in normal mode: stop showing the matches (n and N still work). */
	hide() {
		if (this.hidden || !this.count) return;
		this.hidden = true;
		this.host.viewer?.refreshMarks();
	}

	/** n / N. */
	step(n: number) {
		this.hidden = false;
		if (!this.count) {
			this.host.flash(this.query ? `Not found: ${this.query}` : 'No search: press / to search');
			return;
		}
		this.host.recordJump();
		this.index = (((this.index + n) % this.count) + this.count) % this.count;
		void this.show();
	}

	private setHits(hits: Hit[]) {
		this.hits = hits;
		this.count = hits.length;
		this.perPage.clear();
		hits.forEach((h, i) => {
			const l = this.perPage.get(h.page);
			if (l) l.push(i);
			else this.perPage.set(h.page, [i]);
		});
	}

	private async show() {
		const h = this.hits[this.index];
		const v = this.host.viewer;
		if (!h || !v) return;
		const chars = await this.host.chars.get(h.page);
		// The list may have been replaced meanwhile (the rest of the matches arrived):
		// still the same match if it is at the same place.
		const now = this.hits[this.index];
		if (!now || now.page !== h.page || now.start !== h.start) return;
		const r = rangeRects(chars, h.start, h.end)[0];
		if (r) v.reveal(h.page, r);
		else v.gotoPage(h.page);
		v.refreshMarks();
	}

	marks(page: number): PageMark[] {
		const idx = this.hidden ? undefined : this.perPage.get(page);
		if (!idx) return [];
		const chars = this.host.chars.peekOrLoad(page);
		if (!chars) return [];
		const out: PageMark[] = [];
		for (const i of idx) {
			const h = this.hits[i];
			for (const r of rangeRects(chars, h.start, h.end)) out.push({ r, cls: i === this.index ? 'm-hit m-hit-cur' : 'm-hit' });
		}
		return out;
	}

	/** Matches on a page (shown on grid cells). */
	countOn(page: number): number {
		return this.hidden ? 0 : (this.perPage.get(page)?.length ?? 0);
	}

	/** The current match, for commands that act on it. */
	get current(): Hit | null {
		return this.index >= 0 ? (this.hits[this.index] ?? null) : null;
	}
}
