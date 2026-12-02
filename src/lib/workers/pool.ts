import type { DocInfo, RenderRequest } from '../engine/types';
import type { FromRender, ToRender } from './protocol';
import { spawnWorker } from './spawn';
import renderWorkerUrl from './render.worker.ts?worker&url';
import wasmUrl from 'mupdf-wasm-url?url';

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
	resolve: (b: ImageBitmap | null) => void;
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

	constructor(size = Math.max(1, Math.min((navigator.hardwareConcurrency || 2) - 1, 4))) {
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
			const cb = pending.get(m.id);
			if (cb) {
				pending.delete(m.id);
				cb(m);
			}
		};
		w.onerror = (e) => console.error('render worker error', e.message);
		const init: ToRender = { t: 'init', wasmUrl: new URL(wasmUrl, document.baseURI).href };
		w.postMessage(init);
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
		await Promise.all(this.slots.map((s) => s.ready));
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

	/** Queue a render. Re-submitting the same key updates priority instead of duplicating. */
	render(key: string, hash: string, req: RenderRequest, prio: number, dist = 0): Promise<ImageBitmap | null> {
		const old = this.byKey.get(key);
		if (old && old.gen === this.generation) {
			old.prio = Math.min(old.prio, prio);
			old.dist = Math.min(old.dist, dist);
			return new Promise((resolve) => {
				const prev = old.resolve;
				old.resolve = (b) => {
					prev(b);
					// Only one caller may own the bitmap; later callers get null.
					resolve(null);
				};
			});
		}
		return new Promise((resolve) => {
			const job: Job = { key, hash, req, prio, dist, gen: this.generation, resolve };
			this.byKey.set(key, job);
			this.queue.push(job);
			this.dispatch();
		});
	}

	/** Start a new generation: drop everything queued (running jobs finish). */
	bump() {
		this.generation++;
		this.dropAll();
	}

	private dropAll() {
		for (const j of this.queue) j.resolve(null);
		this.queue = [];
		this.byKey.clear();
	}

	/** Drop queued jobs whose key fails the predicate (pages scrolled past). */
	prune(keep: (key: string) => boolean) {
		this.queue = this.queue.filter((j) => {
			if (keep(j.key)) return true;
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
					this.call(slot, { t: 'render', id: nextId++, hash: j.hash, req: j.req }),
				)
				.then((m) => {
					slot.job = null;
					if (m.t === 'rendered') {
						this.onStats?.(m.ms);
						if (j.gen === this.generation) j.resolve(m.bitmap);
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
