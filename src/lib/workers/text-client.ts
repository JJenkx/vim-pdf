// Main-thread side of the text worker: one worker, separate from the render pool, so
// extraction and searching never delay rendering.
import type { Hit } from '../text/doctext';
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
}

let nextId = 1;

export class TextClient {
	private w: Worker;
	private pending = new Map<number, (m: FromText) => void>();
	private searches = new Map<number, (hits: Hit[], complete: boolean) => void>();
	onProgress?: (p: TextProgress) => void;

	constructor() {
		this.w = spawnWorker(textWorkerUrl, 'text');
		this.w.onmessage = (ev: MessageEvent<FromText>) => this.receive(ev.data);
		this.w.onerror = (e) => console.error('text worker error', e.message);
		this.send({ t: 'init', wasmUrl: new URL(wasmUrl, document.baseURI).href });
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
				cb(m.hits, m.complete);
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

	terminate() {
		this.w.terminate();
	}

	forget(hash: string) {
		this.send({ t: 'forget', hash });
	}

	/** Text and character boxes of one page. */
	async page(page: number): Promise<{ text: string; boxes: Float32Array }> {
		const r = await this.request<'page'>({ t: 'page', id: nextId++, page });
		return { text: r.text, boxes: r.boxes };
	}

	/**
	 * Searches the open document. `onHits` gets every hit found so far: again as pages are
	 * extracted, and a last time with `complete`. Rejects for an invalid regex.
	 * Returns a function that stops further updates.
	 */
	search(
		query: string,
		opts: { regex: boolean; from?: number; to?: number },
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
