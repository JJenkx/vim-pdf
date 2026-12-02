/// <reference lib="webworker" />
// Render worker: loads MuPDF, opens the document from OPFS, renders pages or tiles
// into an OffscreenCanvas and transfers ImageBitmaps (zero-copy) to the main thread.
import { loadMupdf, MupdfEngine } from '../engine/mupdf-adapter';
import type { FromRender, ToRender } from './protocol';
import { readDocSource, readPreview, writePreview } from '../storage/opfs';
import { STREAM_THRESHOLD } from '../engine/types';
import { contentBox } from '../viewer/margins';

declare const self: DedicatedWorkerGlobalScope;

let engine: MupdfEngine | null = null;
let openHash: string | null = null;
let openPassword: string | undefined;
let mu: Awaited<ReturnType<typeof loadMupdf>>['mu'] | null = null;
const queue: ToRender[] = [];
let markReady!: () => void;
/** Settles when MuPDF is loaded (requests that arrive before wait for it). */
const ready = new Promise<void>((r) => (markReady = r));
/** File reads started as soon as an open request arrives, overlapping MuPDF's startup. */
const prefetched = new Map<string, Promise<ArrayBuffer | Blob | null>>();

// The first OPFS access in a fresh worker is slow (~250 ms in Chromium); start it now,
// in parallel with compiling MuPDF.
void navigator.storage.getDirectory().catch(() => null);

function post(msg: FromRender, transfer: Transferable[] = []) {
	self.postMessage(msg, transfer);
}

async function ensureOpen(hash: string, password?: string) {
	if (openHash === hash && engine && password === undefined) return { ok: true as const };
	const bytes = await (prefetched.get(hash) ?? readDocSource(hash, STREAM_THRESHOLD));
	prefetched.delete(hash);
	if (!bytes) return { ok: false as const, reason: 'missing' as const };
	const r = engine!.open(bytes, password ?? (openHash === hash ? openPassword : undefined));
	if (r.ok) {
		openHash = hash;
		openPassword = password;
	} else {
		openHash = null;
	}
	return r;
}

async function handle(m: ToRender) {
	switch (m.t) {
		case 'open': {
			const r = await ensureOpen(m.hash, m.password);
			if (!r.ok) {
				post({ t: 'opened', id: m.id, ok: false, reason: r.reason, message: 'message' in r ? r.message : undefined });
				return;
			}
			post({ t: 'opened', id: m.id, ok: true, info: m.wantInfo ? engine!.info() : undefined });
			return;
		}
		case 'render': {
			const t0 = performance.now();
			const { page, rotation, scale } = m.req;
			if (m.cached) {
				// Previews are cached in OPFS: decoding a 20 KB image beats re-rendering a scan.
				const cached = await readPreview(m.hash, page, rotation, scale);
				if (cached) {
					try {
						const bitmap = await createImageBitmap(cached);
						// Measure the content box here, off the main thread.
						const probe = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true })!;
						probe.drawImage(bitmap, 0, 0);
						const box = contentBox(probe.getImageData(0, 0, bitmap.width, bitmap.height).data, bitmap.width, bitmap.height);
						post({ t: 'rendered', id: m.id, bitmap, ms: performance.now() - t0, box }, [bitmap]);
						return;
					} catch {
						/* corrupt cache entry: render again */
					}
				}
			}
			const r = await ensureOpen(m.hash);
			if (!r.ok) throw new Error('document not open');
			const { width, height, pixels } = engine!.render(m.req);
			const canvas = new OffscreenCanvas(width, height);
			const ctx = canvas.getContext('2d')!;
			ctx.putImageData(new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
			// convertToBlob snapshots the canvas when called, so it runs before the transfer;
			// the existence check, encoding and write all finish after the reply.
			const encoded = m.preview ? canvas.convertToBlob({ type: 'image/webp', quality: 0.8 }) : null;
			encoded?.catch(() => {});
			const box = m.preview ? contentBox(pixels, width, height) : undefined;
			const bitmap = canvas.transferToImageBitmap();
			if (encoded) void writePreview(m.hash, page, rotation, scale, () => encoded).catch(() => {});
			post({ t: 'rendered', id: m.id, bitmap, ms: performance.now() - t0, box }, [bitmap]);
			return;
		}
		case 'links': {
			const r = await ensureOpen(m.hash);
			if (!r.ok) throw new Error('document not open');
			post({ t: 'links', id: m.id, links: engine!.links(m.page) });
			return;
		}
		case 'embed': {
			// A separate engine: the document is changed, and the one used for rendering
			// must stay as it is.
			const src = await readDocSource(m.hash, STREAM_THRESHOLD);
			if (!src) throw new Error('the PDF is not stored here');
			const e = new MupdfEngine(mu!);
			try {
				const r = e.open(src, m.password);
				if (!r.ok) throw new Error(r.reason === 'password' ? 'wrong password' : (r.message ?? 'could not open the PDF'));
				const bytes = e.embed(m.req);
				post({ t: 'embedded', id: m.id, bytes }, [bytes.buffer]);
			} finally {
				e.close();
			}
			return;
		}
		case 'close': {
			if (openHash === m.hash) {
				engine?.close();
				openHash = null;
			}
			return;
		}
	}
}

// Messages are handled strictly one at a time; jobs are small (one page or tile),
// so the pool's scheduler can reorder or drop work that hasn't been sent yet.
let busy = false;
async function pump() {
	if (busy) return;
	busy = true;
	try {
		await ready;
		while (queue.length) {
			const m = queue.shift()!;
			try {
				await handle(m);
			} catch (e) {
				if ('id' in m) post({ t: 'error', id: m.id, message: String(e) });
			}
		}
	} finally {
		busy = false;
	}
}

self.onmessage = (ev: MessageEvent<ToRender>) => {
	const m = ev.data;
	if (m.t === 'init') {
		void loadMupdf(m.wasmUrl, m.module).then(({ mu: loaded, module }) => {
			mu = loaded;
			engine = new MupdfEngine(loaded);
			if (m.share) {
				try {
					post({ t: 'module', module });
				} catch {
					// A browser that can't send compiled modules: the others compile their own.
					post({ t: 'module', module: null });
				}
			}
			post({ t: 'ready' });
			markReady();
		});
		void pump();
		return;
	}
	if (m.t === 'open' && openHash !== m.hash && !prefetched.has(m.hash)) prefetched.set(m.hash, readDocSource(m.hash, STREAM_THRESHOLD));
	queue.push(m);
	void pump();
};
