// The only module allowed to import mupdf (enforced by eslint). It runs in workers.
// MuPDF is AGPL-3.0-or-later, (C) Artifex Software, Inc.
import type * as MuPDF from 'mupdf';
import type {
	DocInfo,
	EmbedRequest,
	EngineCapabilities,
	LinkInfo,
	OpenResult,
	OutlineEntry,
	PageSize,
	PageText,
	PdfEngine,
	RenderRequest,
} from './types';

type Mu = typeof MuPDF;

/**
 * Loads mupdf with its .wasm located at an explicit URL. Workers start from a blob:
 * URL, so the library can't find the file relative to itself.
 */
/**
 * Load MuPDF. With `shared`, an already compiled module (from another worker) is only
 * instantiated: compiling the 10 MB .wasm once instead of once per worker saves CPU
 * time at startup, when the first page is rendering, and the memory of extra copies.
 */
export async function loadMupdf(wasmUrl: string, shared?: WebAssembly.Module | null): Promise<{ mu: Mu; module: WebAssembly.Module }> {
	let module = shared;
	if (!module) {
		// The app's own .wasm (the security policy allows nothing else).
		// eslint-disable-next-line no-restricted-globals
		const res = await fetch(wasmUrl);
		// Streaming compilation needs the application/wasm type; fall back without it.
		module = await WebAssembly.compileStreaming(res.clone()).catch(async () => WebAssembly.compile(await res.arrayBuffer()));
	}
	const mod = module;
	(globalThis as Record<string, unknown>).$libmupdf_wasm_Module = {
		locateFile: () => wasmUrl,
		instantiateWasm: (imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) => {
			void WebAssembly.instantiate(mod, imports).then((inst) => done(inst, mod));
			return {};
		},
	};
	return { mu: await import('mupdf'), module: mod };
}

/**
 * Synchronous, block-cached reads from a Blob (an OPFS file snapshot) for MuPDF's
 * stream interface. FileReaderSync exists in dedicated workers in every browser, so a
 * worker never needs the whole file in memory.
 */
class BlobReader {
	private static BLOCK = 256 * 1024;
	private static MAX_BLOCKS = 64; // 16 MB per worker
	private blocks = new Map<number, Uint8Array>();
	private reader = new FileReaderSync();

	constructor(private blob: Blob) {}

	fileSize() {
		return this.blob.size;
	}

	private block(i: number): Uint8Array {
		let b = this.blocks.get(i);
		if (b) {
			this.blocks.delete(i);
			this.blocks.set(i, b);
			return b;
		}
		const start = i * BlobReader.BLOCK;
		b = new Uint8Array(this.reader.readAsArrayBuffer(this.blob.slice(start, start + BlobReader.BLOCK)));
		this.blocks.set(i, b);
		if (this.blocks.size > BlobReader.MAX_BLOCKS) this.blocks.delete(this.blocks.keys().next().value!);
		return b;
	}

	read(memory: Uint8Array, offset: number, length: number, position: number): number {
		const size = this.blob.size;
		if (position >= size) return 0;
		const end = Math.min(size, position + length);
		let at = position;
		while (at < end) {
			const bi = Math.floor(at / BlobReader.BLOCK);
			const b = this.block(bi);
			const from = at - bi * BlobReader.BLOCK;
			const n = Math.min(b.length - from, end - at);
			if (n <= 0) break;
			memory.set(b.subarray(from, from + n), offset + (at - position));
			at += n;
		}
		return at - position;
	}

	close() {
		this.blocks.clear();
	}
}

/** Light grey page for pages the engine can't read. */
function placeholder(req: RenderRequest, size: PageSize) {
	const rot = ((req.rotation % 360) + 360) % 360;
	const fw = Math.max(1, Math.round((rot % 180 ? size.h : size.w) * req.scale));
	const fh = Math.max(1, Math.round((rot % 180 ? size.w : size.h) * req.scale));
	const width = req.tile ? Math.max(1, Math.min(Math.ceil(req.tile.w), fw - Math.floor(req.tile.x))) : fw;
	const height = req.tile ? Math.max(1, Math.min(Math.ceil(req.tile.h), fh - Math.floor(req.tile.y))) : fh;
	const pixels = new Uint8ClampedArray(width * height * 4).fill(222);
	return { width, height, pixels };
}

export class MupdfEngine implements PdfEngine {
	readonly capabilities: EngineCapabilities = {
		embedAnnotations: true,
		structuredText: true,
		cancellation: false,
	};

	private doc: MuPDF.Document | null = null;
	private pages = new Map<number, MuPDF.Page>();

	constructor(private mu: Mu) {}

	open(source: ArrayBuffer | Blob, password?: string): OpenResult {
		this.close();
		try {
			const from = source instanceof Blob ? new this.mu.Stream(new BlobReader(source)) : source;
			const doc = this.mu.Document.openDocument(from, 'application/pdf');
			if (doc.needsPassword()) {
				if (!password || !doc.authenticatePassword(password)) {
					doc.destroy();
					return { ok: false, reason: 'password' };
				}
			}
			this.doc = doc;
			return { ok: true };
		} catch (e) {
			return { ok: false, reason: 'error', message: String(e) };
		}
	}

	private page(i: number): MuPDF.Page {
		let p = this.pages.get(i);
		if (!p) {
			if (!this.doc) throw new Error('no document');
			p = this.doc.loadPage(i);
			// Keep a handful of pages loaded; parsing a page is the expensive part.
			if (this.pages.size > 16) {
				const [k, old] = this.pages.entries().next().value!;
				old.destroy();
				this.pages.delete(k);
			}
			this.pages.set(i, p);
		}
		return p;
	}

	info(): DocInfo {
		const doc = this.doc;
		if (!doc) throw new Error('no document');
		const pageCount = doc.countPages();
		const sizes: PageSize[] = new Array(pageCount);
		const broken: number[] = [];
		let last: PageSize = { w: 612, h: 792 };
		for (let i = 0; i < pageCount; i++) {
			try {
				const p = doc.loadPage(i);
				const [x0, y0, x1, y1] = p.getBounds();
				p.destroy();
				if (!(x1 - x0 > 0 && y1 - y0 > 0)) throw new Error('empty page box');
				sizes[i] = last = { w: x1 - x0, h: y1 - y0 };
			} catch {
				// A malformed page shouldn't stop the book from opening: borrow a neighbour's size.
				broken.push(i);
				sizes[i] = last;
			}
		}
		const outline: OutlineEntry[] = [];
		type Item = NonNullable<ReturnType<MuPDF.Document["loadOutline"]>>[number];
		const walk = (items: Item[] | null | undefined, depth: number) => {
			for (const it of items ?? []) {
				let page = typeof it.page === 'number' ? it.page : -1;
				if (page < 0 && it.uri) {
					try {
						page = doc.resolveLink(it.uri);
					} catch {
						page = -1;
					}
				}
				const external = it.uri && !it.uri.startsWith('#') && page < 0 ? it.uri : undefined;
				outline.push({ title: it.title ?? '', page, uri: external, depth });
				walk(it.down, depth + 1);
			}
		};
		try {
			walk(doc.loadOutline(), 0);
		} catch {
			/* broken outline: show none */
		}
		let title: string | undefined;
		try {
			title = doc.getMetaData('info:Title') || undefined;
		} catch {
			title = undefined;
		}
		return { pageCount, sizes, broken, outline, title };
	}

	render(req: RenderRequest) {
		try {
			return this.renderPage(req);
		} catch (e) {
			if (!this.doc) throw e;
			return placeholder(req, this.sizeHint(req.page));
		}
	}

	private sizeHint(i: number): PageSize {
		try {
			const [x0, y0, x1, y1] = this.page(i).getBounds();
			return { w: x1 - x0, h: y1 - y0 };
		} catch {
			return { w: 612, h: 792 };
		}
	}

	private renderPage(req: RenderRequest) {
		const mu = this.mu;
		const page = this.page(req.page);
		const [bx0, by0, bx1, by1] = page.getBounds();
		let m = mu.Matrix.concat(mu.Matrix.translate(-bx0, -by0), mu.Matrix.scale(req.scale, req.scale));
		const w = (bx1 - bx0) * req.scale;
		const h = (by1 - by0) * req.scale;
		const rot = ((req.rotation % 360) + 360) % 360;
		if (rot) {
			m = mu.Matrix.concat(m, mu.Matrix.rotate(rot));
			const shift: [number, number] = rot === 90 ? [h, 0] : rot === 180 ? [w, h] : [0, w];
			m = mu.Matrix.concat(m, mu.Matrix.translate(shift[0], shift[1]));
		}
		const fullW = Math.round(rot % 180 ? h : w);
		const fullH = Math.round(rot % 180 ? w : h);
		const t = req.tile ?? { x: 0, y: 0, w: fullW, h: fullH };
		const tx = Math.max(0, Math.floor(t.x));
		const ty = Math.max(0, Math.floor(t.y));
		const tw = Math.max(1, Math.min(Math.ceil(t.w), fullW - tx));
		const th = Math.max(1, Math.min(Math.ceil(t.h), fullH - ty));
		const pix = new mu.Pixmap(mu.ColorSpace.DeviceRGB, [tx, ty, tx + tw, ty + th], true);
		pix.clear(255);
		const dev = new mu.DrawDevice(m, pix);
		try {
			page.run(dev, mu.Matrix.identity);
			dev.close();
		} finally {
			dev.destroy();
		}
		// Copy out of WASM memory: the view dies with the pixmap.
		const pixels = new Uint8ClampedArray(pix.getPixels());
		const width = pix.getWidth();
		const height = pix.getHeight();
		pix.destroy();
		return { width, height, pixels };
	}

	links(pageIndex: number): LinkInfo[] {
		const doc = this.doc;
		if (!doc) return [];
		const out: LinkInfo[] = [];
		let links;
		let ox: number;
		let oy: number;
		try {
			const page = this.page(pageIndex);
			[ox, oy] = page.getBounds();
			links = page.getLinks();
		} catch {
			return [];
		}
		for (const l of links) {
			const [x0, y0, x1, y1] = l.getBounds();
			const info: LinkInfo = { rect: [x0 - ox, y0 - oy, x1 - ox, y1 - oy], page: -1 };
			if (l.isExternal()) info.uri = l.getURI();
			else {
				try {
					const dest = doc.resolveLinkDestination(l);
					info.page = typeof dest.page === 'number' ? dest.page : doc.resolveLink(l);
					if (info.page >= 0) {
						const [tx, ty] = this.page(info.page).getBounds();
						if (Number.isFinite(dest.x)) info.x = Math.max(0, dest.x - tx);
						if (Number.isFinite(dest.y)) info.y = Math.max(0, dest.y - ty);
					}
				} catch {
					try {
						info.page = doc.resolveLink(l);
					} catch {
						info.page = -1;
					}
				}
			}
			out.push(info);
		}
		return out;
	}

	embed(req: EmbedRequest): Uint8Array {
		const pdf = this.doc?.asPDF();
		if (!pdf) throw new Error('not a PDF document');
		const pdfPage = (i: number) => {
			const p = this.page(i);
			if (!(p instanceof this.mu.PDFPage)) throw new Error('not a PDF page');
			return p;
		};
		// Annotation coordinates are page space; ours are relative to the page box.
		for (const h of req.highlights) {
			const page = pdfPage(h.page);
			const [ox, oy] = page.getBounds();
			const a = page.createAnnotation('Highlight');
			a.setColor(h.color);
			a.setQuadPoints(h.rects.map(([x0, y0, x1, y1]) => [x0 + ox, y0 + oy, x1 + ox, y0 + oy, x0 + ox, y1 + oy, x1 + ox, y1 + oy]));
			if (h.text) a.setContents(h.text);
			a.update();
		}
		// Bookmarks become notes in the left margin, at their position.
		for (const b of req.bookmarks) {
			const page = pdfPage(b.page);
			const [ox, oy] = page.getBounds();
			const a = page.createAnnotation('Text');
			a.setRect([ox + 4, oy + b.y, ox + 24, oy + b.y + 20]);
			a.setIcon('Note');
			a.setContents(b.text);
			a.update();
		}
		const buf = pdf.saveToBuffer('garbage=compact');
		try {
			return buf.asUint8Array().slice();
		} finally {
			buf.destroy();
		}
	}

	text(pageIndex: number): PageText {
		const empty: PageText = { text: '', boxes: new Float32Array(0) };
		let page;
		try {
			page = this.page(pageIndex);
		} catch {
			return empty;
		}
		const [ox, oy] = page.getBounds();
		let st;
		try {
			st = page.toStructuredText('');
		} catch {
			return empty;
		}
		const chars: string[] = [];
		const boxes: number[] = [];
		let last = [0, 0, 0, 0];
		const push = (c: string, b: number[]) => {
			for (let k = 0; k < c.length; k++) {
				chars.push(c[k]);
				boxes.push(b[0], b[1], b[2], b[3]);
			}
		};
		try {
			st.walk({
				onChar(c, _origin, _font, _size, q) {
					const xs = [q[0], q[2], q[4], q[6]];
					const ys = [q[1], q[3], q[5], q[7]];
					last = [Math.min(...xs) - ox, Math.min(...ys) - oy, Math.max(...xs) - ox, Math.max(...ys) - oy];
					push(c, last);
				},
				endLine() {
					push('\n', [last[2], last[1], last[2], last[3]]);
				},
				endTextBlock() {
					push('\n', [last[2], last[1], last[2], last[3]]);
				},
			});
		} finally {
			st.destroy();
		}
		return { text: chars.join(''), boxes: Float32Array.from(boxes) };
	}

	close() {
		for (const p of this.pages.values()) p.destroy();
		this.pages.clear();
		this.doc?.destroy();
		this.doc = null;
	}
}
