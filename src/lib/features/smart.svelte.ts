// Smart jump and overview: from a reference (a link, a citation, "Figure 2", "(4)") to
// where it points. Links are followed as they are; text references are looked up in the
// document's text (see text/refs.ts). Overview shows the target in an overlay without
// moving, and next/previous_preview step through other candidates.
import type { LinkInfo } from '../engine/types';
import type { PageTextCache } from '../text/page-cache';
import { charAt, rangeRects, type PageChars } from '../text/rects';
import { describeRef, rankTargets, refAt, targetPatterns, type Ref } from '../text/refs';
import type { PagePoint, Viewer } from '../viewer/viewer';
import type { TextClient } from '../workers/text-client';

export interface SmartHost {
	hash: string;
	viewer: Viewer | null;
	/** The text worker, told about the open document now if it was waiting for the first sharp page. */
	textNow(): TextClient | null;
	chars: PageTextCache;
}

/** A place a reference may point to. */
export interface Target {
	hash: string;
	page: number;
	/** Points from the top of the page to the target's top. */
	y: number;
	/** Text at the target, for the overview title. */
	snippet: string;
}

export interface Overview {
	title: string;
	targets: Target[];
	index: number;
}

/** A link's rectangle contains the point. */
export function linkAt(c: PageChars | undefined, pt: { x: number; y: number }): LinkInfo | null {
	for (const l of c?.links ?? []) {
		const [x0, y0, x1, y1] = l.rect;
		if (pt.x >= x0 && pt.x <= x1 && pt.y >= y0 && pt.y <= y1) return l;
	}
	return null;
}

export class SmartJump {
	overview: Overview | null = $state.raw(null);

	constructor(private host: SmartHost) {}

	/** The reference (or internal link) at a page point, with its targets, best first. */
	async resolveAt(pt: PagePoint): Promise<{ what: string; targets: Target[] } | null> {
		const c = await this.host.chars.get(pt.page);
		const link = linkAt(c, pt);
		if (link && link.page >= 0) {
			return { what: 'link', targets: [{ hash: this.host.hash, page: link.page, y: link.y ?? 0, snippet: `page ${link.page + 1}` }] };
		}
		return this.resolveIndex(pt.page, charAt(c, pt.x, pt.y));
	}

	/** The reference at a character of a page (a selection's start), with its targets. */
	async resolveIndex(page: number, index: number): Promise<{ what: string; targets: Target[] } | null> {
		const c = await this.host.chars.get(page);
		const ref = refAt(c.text, index);
		return ref ? this.resolveRef(page, ref) : null;
	}

	async resolveRef(page: number, ref: Ref): Promise<{ what: string; targets: Target[] }> {
		const text = this.host.textNow();
		const what = describeRef(ref);
		if (!text) return { what, targets: [] };
		const patterns = targetPatterns(ref);
		const found = await text.find(patterns, 200);
		for (const hits of found) {
			const ranked = rankTargets(ref, page, hits).slice(0, 20);
			if (!ranked.length) continue;
			const targets: Target[] = [];
			for (const h of ranked) {
				const c = await this.host.chars.get(h.page);
				const r = rangeRects(c, h.start, h.end)[0];
				const line = c.text.slice(h.start, c.text.indexOf('\n', h.end) >>> 0 || h.end + 80).slice(0, 90);
				targets.push({ hash: this.host.hash, page: h.page, y: r ? r[1] : 0, snippet: line.trim() });
			}
			return { what, targets };
		}
		return { what, targets: [] };
	}

	show(title: string, targets: Target[]) {
		this.overview = targets.length ? { title, targets, index: 0 } : null;
	}

	step(n: number) {
		const o = this.overview;
		if (!o) return false;
		this.overview = { ...o, index: (((o.index + n) % o.targets.length) + o.targets.length) % o.targets.length };
		return true;
	}

	close() {
		this.overview = null;
	}

	get current(): Target | null {
		const o = this.overview;
		return o ? o.targets[o.index] : null;
	}
}
