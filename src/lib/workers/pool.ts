import type { DocInfo, EmbedRequest, RenderRequest } from '../engine/types';
import type { FromRender, ToRender } from './protocol';
import type { Box } from '../viewer/margins';
import { spawnWorker } from './spawn';
import renderWorkerUrl from './render.worker.ts?worker&url';
import wasmUrl from 'mupdf-wasm-url?url';

/**
 * Keys starting with this belong to someone other than the viewer (the overview, the
 * helper): the viewer's bump and prune leave them alone.
 */
export const FOREIGN = '!';
const foreign = (k: string) => k.startsWith(FOREIGN);

/** Start a worker's MuPDF with a shared compiled module, or without one if it can't be sent. */
export function sendInit(w: Worker, wasmUrl: string, module: WebAssembly.Module | null) {
	try {
		w.postMessage({ t: 'init', wasmUrl, module } satisfies ToRender);
	} catch {
		w.postMessage({ t: 'init', wasmUrl } satisfies ToRender);
	}
}

/** Lower runs first. */
export const enum Prio {
	Visible = 0,
	Ahead = 1,
	Near = 2,
	Background = 3,
}

interface Job {
	key: string;
	hash: string;
	req: RenderRequest;
	prio: number;
	/** Distance from the viewport, used to break ties within a priority. */
	dist: number;
	gen: number;
	/** Cache the result in OPFS (previews), and serve it from there when present. */
	persist: boolean;
	resolve: (r: Rendered | null) => void;
}

export interface Rendered {
	bitmap: ImageBitmap;
	/** Content box in pixels (previews only; null for a blank page). */
	box?: Box | null;
}

interface Slot {
	w: Worker;
	job: Job | null;
	ready: Promise<void>;
	pending: Map<number, (m: FromRender) => void>;
}

let nextId = 1;

/**
 * A pool of render workers fed from one priority queue on the main thread.
 * Each worker holds at most one job, so anything still queued can be reordered or
 * dropped (by generation) before it costs anything.
 */
export class RenderPool {
	private slots: Slot[] = [];
	private queue: Job[] = [];
	private byKey = new Map<string, Job>();
	/** Jobs older than this are dropped before they start. */
	generation = 0;
	/** While true, Background jobs wait (scrolling, zooming or typing). */
	interacting = false;
	private interactTimer = 0;
	onStats?: (ms: number) => void;

	/** MuPDF compiled by the first worker, for the others (null: each compiles its own). */
	readonly wasmModule: Promise<WebAssembly.Module | null>;
	private gotModule!: (m: WebAssembly.Module | null) => void;

	/** `shared`: MuPDF compiled by another pool, to instantiate instead of compiling again. */
	constructor(size = Math.max(1, Math.min((navigator.hardwareConcurrency || 2) - 1, 4)), private shared?: Promise<WebAssembly.Module | null>) {
		this.wasmModule = shared ?? new Promise((r) => (this.gotModule = r));
		for (let i = 0; i < size; i++) this.slots.push(this.makeSlot(i));
	}

	get size() {
		return this.slots.length;
	}

	private makeSlot(i: number): Slot {
		const w = spawnWorker(renderWorkerUrl, `render-${i}`);
		const pending = new Map<number, (m: FromRender) => void>();
		let markReady!: () => void;
		const ready = new Promise<void>((r) => (markReady = r));
		const slot: Slot = { w, job: null, ready, pending };
		w.onmessage = (ev: MessageEvent<FromRender>) => {
			const m = ev.data;
			if (m.t === 'ready') return markReady();
			if (m.t === 'module') return this.gotModule(m.module);
			const cb = pending.get(m.id);
			if (cb) {
				pending.delete(m.id);
				cb(m);
			}
		};
		w.onerror = (e) => console.error('render worker error', e.message);
		const url = new URL(wasmUrl, document.baseURI).href;
		if (i === 0 && !this.shared) w.postMessage({ t: 'init', wasmUrl: url, share: true } satisfies ToRender);
		else void this.wasmModule.then((module) => sendInit(w, url, module));
		return slot;
	}

	private call(slot: Slot, msg: ToRender & { id: number }): Promise<FromRender> {
		return new Promise((resolve) => {
			slot.pending.set(msg.id, resolve);
			slot.w.postMessage(msg);
		});
	}

	/**
	 * Opens a document in every worker. The first worker also reads page sizes and the
	 * outline (skipped when the caller already has them cached).
	 */
	async open(hash: string, opts: { password?: string; wantInfo: boolean }) {
		// Not waiting for the workers to be ready: each queues the request and starts reading
		// the file while MuPDF is still compiling.
		const results = await Promise.all(
			this.slots.map((s, i) =>
				this.call(s, {
					t: 'open',
					id: nextId++,
					hash,
					password: opts.password,
					wantInfo: opts.wantInfo && i === 0,
				}),
			),
		);
		const first = results[0];
		if (first.t !== 'opened') throw new Error('unexpected reply');
		return first as Extract<FromRender, { t: 'opened' }> & { info?: DocInfo };
	}

	/** A copy of a stored document with annotations embedded (on the first worker). */
	async embed(hash: string, password: string | undefined, req: EmbedRequest): Promise<Uint8Array> {
		const r = await this.call(this.slots[0], { t: 'embed', id: nextId++, hash, password, req });
		if (r.t === 'embedded') return r.bytes;
		throw new Error(r.t === 'error' ? r.message : 'unexpected reply');
	}

	close(hash: string) {
		this.dropAll();
		for (const s of this.slots) s.w.postMessage({ t: 'close', hash } satisfies ToRender);
	}

	/** Mark user interaction; background work pauses until 300 ms after the last one. */
	touch() {
		this.interacting = true;
		clearTimeout(this.interactTimer);
		this.interactTimer = window.setTimeout(() => {
			this.interacting = false;
			this.dispatch();
		}, 300);
	}

	/** Queue a render. Callers must not submit a key that is already queued; use reprioritize. */
	render(key: string, hash: string, req: RenderRequest, prio: number, dist = 0, persist = false): Promise<Rendered | null> {
		return new Promise((resolve) => {
			const old = this.byKey.get(key);
			if (old) {
				// Shouldn't happen; keep the newer request and release the older caller.
				old.resolve(null);
				this.queue.splice(this.queue.indexOf(old), 1);
			}
			const job: Job = { key, hash, req, prio, dist, gen: this.generation, persist, resolve };
			this.byKey.set(key, job);
			this.queue.push(job);
			this.scheduleDispatch();
		});
	}

	private dispatchQueued = false;
	/** Dispatch after the current task, so jobs submitted together start in priority order. */
	private scheduleDispatch() {
		if (this.dispatchQueued) return;
		this.dispatchQueued = true;
		queueMicrotask(() => {
			this.dispatchQueued = false;
			this.dispatch();
		});
	}

	/** Raise the priority of a queued job. Returns false if it isn't queued. */
	reprioritize(key: string, prio: number, dist: number): boolean {
		const j = this.byKey.get(key);
		if (!j) return false;
		j.prio = Math.min(j.prio, prio);
		j.dist = Math.min(j.dist, dist);
		return true;
	}

	/**
	 * Start a new generation: drop everything queued except jobs `keep` accepts, which
	 * move to the new generation. Jobs already running finish; their result is discarded.
	 */
	bump(keep?: (key: string) => boolean) {
		this.generation++;
		const kept: Job[] = [];
		for (const j of this.queue) {
			if (foreign(j.key) || keep?.(j.key)) {
				j.gen = this.generation;
				kept.push(j);
			} else {
				this.byKey.delete(j.key);
				j.resolve(null);
			}
		}
		this.queue = kept;
		// Kept jobs already running in a worker stay valid too.
		for (const slot of this.slots) if (slot.job && (foreign(slot.job.key) || keep?.(slot.job.key))) slot.job.gen = this.generation;
	}

	private dropAll() {
		for (const j of this.queue) j.resolve(null);
		this.queue = [];
		this.byKey.clear();
	}

	/** Drop queued jobs whose key fails the predicate (pages scrolled past). */
	prune(keep: (key: string) => boolean) {
		this.queue = this.queue.filter((j) => {
			if (foreign(j.key) || keep(j.key)) return true;
			this.byKey.delete(j.key);
			j.resolve(null);
			return false;
		});
	}

	private pick(): Job | undefined {
		let best = -1;
		for (let i = 0; i < this.queue.length; i++) {
			const j = this.queue[i];
			if (j.prio >= Prio.Background && this.interacting) continue;
			if (best < 0) {
				best = i;
				continue;
			}
			const b = this.queue[best];
			if (j.prio < b.prio || (j.prio === b.prio && j.dist < b.dist)) best = i;
		}
		if (best < 0) return undefined;
		return this.queue.splice(best, 1)[0];
	}

	private dispatch() {
		for (const slot of this.slots) {
			if (slot.job) continue;
			let job: Job | undefined;
			while ((job = this.pick())) {
				this.byKey.delete(job.key);
				if (job.gen === this.generation) break;
				job.resolve(null);
			}
			if (!job) return;
			const j = job;
			slot.job = j;
			void slot.ready
				.then(() =>
					this.call(slot, {
						t: 'render',
						id: nextId++,
						hash: j.hash,
						req: j.req,
						preview: j.persist,
						// A cold OPFS read costs ~250 ms in a fresh Chromium worker, while a preview
						// renders in a few: only background work reads the cache.
						cached: j.persist && j.prio >= Prio.Background,
					}),
				)
				.then((m) => {
					slot.job = null;
					if (m.t === 'rendered') {
						this.onStats?.(m.ms);
						if (j.gen === this.generation) j.resolve({ bitmap: m.bitmap, box: m.box });
						else {
							m.bitmap.close();
							j.resolve(null);
						}
					} else {
						if (m.t === 'error') console.warn('render failed', j.key, m.message);
						j.resolve(null);
					}
					this.dispatch();
				});
		}
	}

	terminate() {
		this.dropAll();
		for (const s of this.slots) s.w.terminate();
		this.slots = [];
	}
}
