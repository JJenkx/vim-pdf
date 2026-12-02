// A document's text held in memory for search. Pages are normalized once and joined
// into one string with page offsets; a plain search over a 1,000-page book (2-3 MB of
// text) takes a few milliseconds, and a regex search uses the same string.

import { hasCapital, normalize, normalizeQuery, type Normalized } from './normalize';

export interface Hit {
	page: number;
	/** Range in the page's raw text (UTF-16 units, end exclusive). */
	start: number;
	end: number;
}

export interface SearchOptions {
	regex?: boolean;
	/** Only pages in [from, to] (chapter search). */
	from?: number;
	to?: number;
	/** Stop after this many hits. */
	limit?: number;
}

export class SearchError extends Error {}

export class DocText {
	private pages: (Normalized | null)[];
	private joined: { text: string; lower: string; offsets: Int32Array } | null = null;

	constructor(pageCount: number) {
		this.pages = new Array(pageCount).fill(null);
	}

	get pageCount() {
		return this.pages.length;
	}

	has(page: number) {
		return this.pages[page] != null;
	}

	/** Pages whose text is known. */
	get known() {
		return this.pages.reduce((n, p) => n + (p ? 1 : 0), 0);
	}

	/** The page's normalized text, if known. */
	pageText(page: number): Normalized | null {
		return this.pages[page] ?? null;
	}

	set(page: number, raw: string) {
		this.pages[page] = normalize(raw);
		this.joined = null;
	}

	private join() {
		if (this.joined) return this.joined;
		const parts: string[] = [];
		const lowers: string[] = [];
		const offsets = new Int32Array(this.pages.length + 1);
		let at = 0;
		for (let i = 0; i < this.pages.length; i++) {
			offsets[i] = at;
			const p = this.pages[i];
			const t = p?.text ?? '';
			parts.push(t, '\n');
			lowers.push(p?.lower ?? '', '\n');
			at += t.length + 1;
		}
		offsets[this.pages.length] = at;
		this.joined = { text: parts.join(''), lower: lowers.join(''), offsets };
		return this.joined;
	}

	/** Every match, in document order. Throws SearchError for an invalid regex. */
	search(query: string, opts: SearchOptions = {}): Hit[] {
		const j = this.join();
		const caseSensitive = hasCapital(query, !!opts.regex);
		const hay = caseSensitive ? j.text : j.lower;
		const from = j.offsets[Math.max(0, opts.from ?? 0)];
		const to = j.offsets[Math.min(this.pages.length, (opts.to ?? this.pages.length - 1) + 1)];
		const limit = opts.limit ?? 100_000;
		const hits: Hit[] = [];
		const push = (s: number, e: number) => {
			const h = this.toHit(s, e);
			if (h) hits.push(h);
		};
		if (opts.regex) {
			let re: RegExp;
			try {
				re = new RegExp(query, caseSensitive ? 'gu' : 'giu');
			} catch (e) {
				throw new SearchError(e instanceof Error ? e.message : String(e));
			}
			re.lastIndex = from;
			let m: RegExpExecArray | null;
			while (hits.length < limit && (m = re.exec(hay)) && m.index < to) {
				if (m[0].length === 0) {
					re.lastIndex++;
					continue;
				}
				push(m.index, m.index + m[0].length);
			}
		} else {
			const q = normalizeQuery(query);
			const needle = caseSensitive ? q : q.toLowerCase();
			if (!needle) return [];
			let i = hay.indexOf(needle, from);
			while (i >= 0 && i < to && hits.length < limit) {
				push(i, i + needle.length);
				i = hay.indexOf(needle, i + needle.length);
			}
		}
		return hits;
	}

	/** Map a range of the joined text to a page and a raw-text range (clipped to the page). */
	private toHit(s: number, e: number): Hit | null {
		const off = this.join().offsets;
		let lo = 0;
		let hi = this.pages.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (off[mid] <= s) lo = mid;
			else hi = mid - 1;
		}
		const p = this.pages[lo];
		if (!p) return null;
		const ls = s - off[lo];
		const le = Math.min(e - off[lo], p.text.length);
		if (ls >= p.text.length || le <= ls) return null;
		return { page: lo, start: p.map[ls], end: p.map[le - 1] + 1 };
	}
}

/** Index of the first hit at or after (page, char), wrapping to 0. */
export function firstAfter(hits: Hit[], page: number, char = 0): number {
	for (let i = 0; i < hits.length; i++) {
		const h = hits[i];
		if (h.page > page || (h.page === page && h.start >= char)) return i;
	}
	return hits.length ? 0 : -1;
}

/** Hits as (page, start, end) triples, cheap to send between threads. */
export function packHits(hits: Hit[]): Int32Array {
	const out = new Int32Array(hits.length * 3);
	hits.forEach((h, i) => {
		out[i * 3] = h.page;
		out[i * 3 + 1] = h.start;
		out[i * 3 + 2] = h.end;
	});
	return out;
}

export function unpackHits(p: Int32Array): Hit[] {
	const out: Hit[] = new Array(p.length / 3);
	for (let i = 0; i < out.length; i++) out[i] = { page: p[i * 3], start: p[i * 3 + 1], end: p[i * 3 + 2] };
	return out;
}
