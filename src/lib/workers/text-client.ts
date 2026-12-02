// Main-thread side of the text worker: one worker, separate from the render pool, so
// extraction and searching never delay rendering.
import { unpackHits, type Hit } from '../text/doctext';
import type { LinkInfo } from '../engine/types';
import type { FromText, LibraryHit, LibraryNoteHit, ToText } from './protocol';
import { spawnWorker } from './spawn';
import textWorkerUrl from './text.worker.ts?worker&url';
import wasmUrl from 'mupdf-wasm-url?url';

export interface TextProgress {
	hash: string;
	known: number;
	total: number;
	done: boolean;
	textless: number;
	background: boolean;
	failed: boolean;
}

let nextId = 1;

export class TextClient {
	private worker: Worker | null = null;
	private pending = new Map<number, (m: FromText) => void>();
	private searches = new Map<number, (hits: Hit[], complete: boolean) => void>();
	onProgress?: (p: TextProgress) => void;

	/** `shared`: MuPDF already compiled by the render workers, if they have it. */
	constructor(private shared?: () => Promise<WebAssembly.Module | null> | undefined) {}

	/** The worker starts on first use, so it doesn't compete with the first render. */
	private get w(): Worker {
		if (!this.worker) {
			const w = spawnWorker(textWorkerUrl, 'text');
			w.onmessage = (ev: MessageEvent<FromText>) => this.receive(ev.data);
			w.onerror = (e) => console.error('text worker error', e.message);
			const url = new URL(wasmUrl, document.baseURI).href;
			// Instantiate the render workers' compiled MuPDF rather than compiling another copy.
			const shared = this.shared?.() ?? Promise.resolve(null);
			void shared.then((module) => {
				try {
					w.postMessage({ t: 'init', wasmUrl: url, module } satisfies ToText);
				} catch {
					w.postMessage({ t: 'init', wasmUrl: url } satisfies ToText);
				}
			});
			this.worker = w;
		}
		return this.worker;
	}

	private send(m: ToText, transfer: Transferable[] = []) {
		this.w.postMessage(m, transfer);
	}

	private receive(m: FromText) {
		if (m.t === 'ready') return;
		if (m.t === 'progress') return this.onProgress?.(m);
		if (m.t === 'hits') {
			const cb = this.searches.get(m.id);
			if (cb) {
				if (m.complete) this.searches.delete(m.id);
				cb(unpackHits(m.packed), m.complete);
			}
			return;
		}
		const search = this.searches.get(m.id);
		if (m.t === 'error' && search) {
			this.searches.delete(m.id);
			const settle = this.pending.get(m.id);
			this.pending.delete(m.id);
			settle?.(m);
			return;
		}
		const cb = this.pending.get(m.id);
		if (cb) {
			this.pending.delete(m.id);
			cb(m);
		}
	}

	private request<T extends FromText['t']>(m: ToText & { id: number }): Promise<Extract<FromText, { t: T }>> {
		return new Promise((resolve, reject) => {
			this.pending.set(m.id, (r) => (r.t === 'error' ? reject(new Error(r.message)) : resolve(r as Extract<FromText, { t: T }>)));
			this.send(m);
		});
	}

	open(hash: string, pageCount: number, start: number, password?: string) {
		this.searches.clear();
		this.send({ t: 'open', hash, pageCount, start, password });
	}

	close() {
		this.searches.clear();
		this.send({ t: 'close' });
	}

	/** Index another document while the open one has nothing left to read. */
	background(hash: string, pageCount: number, password?: string) {
		this.send({ t: 'background', hash, pageCount, start: 0, password });
	}

	terminate() {
		this.worker?.terminate();
		this.worker = null;
	}

	forget(hash: string) {
		this.send({ t: 'forget', hash });
	}

	/** Text, character boxes and links of one page. */
	async page(page: number): Promise<{ text: string; boxes: Float32Array; links: LinkInfo[] }> {
		const r = await this.request<'page'>({ t: 'page', id: nextId++, page });
		return { text: r.text, boxes: r.boxes, links: r.links };
	}

	/** Matches for each regex pattern (up to `limit` each), over the open document. */
	async find(patterns: string[], limit = 200): Promise<Hit[][]> {
		const r = await this.request<'found'>({ t: 'find', id: nextId++, patterns, limit });
		return r.packed.map(unpackHits);
	}

	/**
	 * Searches the open document. `onHits` gets every hit found so far: again as pages are
	 * extracted, and a last time with `complete`. Rejects for an invalid regex.
	 * Returns a function that stops further updates.
	 */
	search(
		query: string,
		opts: { regex: boolean; from?: number; to?: number; near?: number },
		onHits: (hits: Hit[], complete: boolean) => void,
	): { cancel: () => void; error: Promise<string | null> } {
		const id = nextId++;
		let settle!: (e: string | null) => void;
		const error = new Promise<string | null>((r) => (settle = r));
		this.searches.set(id, (hits, complete) => {
			onHits(hits, complete);
			if (complete) settle(null);
		});
		this.pending.set(id, (m) => settle(m.t === 'error' ? m.message : null));
		this.send({ t: 'search', id, query, ...opts });
		return {
			cancel: () => {
				if (this.searches.delete(id)) this.send({ t: 'cancel', id });
				this.pending.delete(id);
				settle(null);
			},
			error,
		};
	}

	async library(query: string): Promise<{ docs: LibraryHit[]; notes: LibraryNoteHit[]; ms: number }> {
		const r = await this.request<'library'>({ t: 'library', id: nextId++, query });
		return { docs: r.docs, notes: r.notes, ms: r.ms };
	}
}
