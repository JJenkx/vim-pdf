// Character boxes of recently used pages, fetched from the text worker on demand.
// Overlays are drawn synchronously: a page whose boxes aren't here yet is drawn
// without them and redrawn when they arrive (onLoad).
import type { TextClient } from '../workers/text-client';
import type { PageChars } from './rects';

const LIMIT = 64;

export class PageTextCache {
	// Not view state: plain Maps.
	private pages = new Map<number, PageChars>();
	private loading = new Map<number, Promise<PageChars>>();
	private gen = 0;
	onLoad?: (page: number) => void;

	constructor(private client: () => TextClient | null) {}

	peek(page: number): PageChars | undefined {
		const c = this.pages.get(page);
		if (c) {
			// Most recently used last.
			this.pages.delete(page);
			this.pages.set(page, c);
		}
		return c;
	}

	/** Boxes of a page; also starts loading them when absent (then onLoad fires). */
	peekOrLoad(page: number): PageChars | undefined {
		const c = this.peek(page);
		if (!c) void this.get(page);
		return c;
	}

	get(page: number): Promise<PageChars> {
		const c = this.peek(page);
		if (c) return Promise.resolve(c);
		let p = this.loading.get(page);
		if (p) return p;
		const client = this.client();
		if (!client) return Promise.resolve({ text: '', boxes: new Float32Array(0) });
		const gen = this.gen;
		p = client.page(page).then(
			(r) => {
				this.loading.delete(page);
				if (gen !== this.gen) return r;
				this.pages.set(page, r);
				while (this.pages.size > LIMIT) this.pages.delete(this.pages.keys().next().value!);
				this.onLoad?.(page);
				return r;
			},
			() => {
				this.loading.delete(page);
				return { text: '', boxes: new Float32Array(0) };
			},
		);
		this.loading.set(page, p);
		return p;
	}

	/** Forget everything (another document was opened). */
	clear() {
		this.gen++;
		this.pages.clear();
		this.loading.clear();
	}
}
