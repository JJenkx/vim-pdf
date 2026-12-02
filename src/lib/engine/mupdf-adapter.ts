// The only module allowed to import mupdf (enforced by eslint). It runs in workers.
// MuPDF is AGPL-3.0-or-later, (C) Artifex Software, Inc.
import type * as MuPDF from 'mupdf';
import type {
	DocInfo,
	EngineCapabilities,
	LinkInfo,
	OpenResult,
	OutlineEntry,
	PageSize,
	PdfEngine,
	RenderRequest,
} from './types';

type Mu = typeof MuPDF;

/**
 * Loads mupdf with its .wasm located at an explicit URL. Workers start from a blob:
 * URL, so the library can't find the file relative to itself.
 */
export async function loadMupdf(wasmUrl: string): Promise<Mu> {
	(globalThis as Record<string, unknown>).$libmupdf_wasm_Module = {
		locateFile: () => wasmUrl,
	};
	return await import('mupdf');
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

	open(bytes: ArrayBuffer, password?: string): OpenResult {
		this.close();
		try {
			const doc = this.mu.Document.openDocument(bytes, 'application/pdf');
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
		for (let i = 0; i < pageCount; i++) {
			const p = doc.loadPage(i);
			const [x0, y0, x1, y1] = p.getBounds();
			sizes[i] = { w: x1 - x0, h: y1 - y0 };
			p.destroy();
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
		return { pageCount, sizes, outline, title };
	}

	render(req: RenderRequest) {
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
		for (const l of this.page(pageIndex).getLinks()) {
			const [x0, y0, x1, y1] = l.getBounds();
			const uri = l.getURI();
			let page = -1;
			if (!l.isExternal()) {
				try {
					page = doc.resolveLink(l);
				} catch {
					page = -1;
				}
			}
			out.push({ rect: [x0, y0, x1, y1], page, uri: l.isExternal() ? uri : undefined });
		}
		return out;
	}

	close() {
		for (const p of this.pages.values()) p.destroy();
		this.pages.clear();
		this.doc?.destroy();
		this.doc = null;
	}
}
