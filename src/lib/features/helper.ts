// The helper: a second view showing a portal's destination (or any region of a page),
// in a pane beside the document or popped out into its own window. The overview overlay
// uses the same region renderer.
//
// A region of the open document renders on the viewer's workers (the document is open
// there already; FOREIGN keys keep the viewer from dropping the job). Another document
// renders on a one-worker pool of its own, started only when needed.
import type { PageSize } from '../engine/types';
import { FOREIGN, Prio, RenderPool } from '../workers/pool';

export interface RegionDoc {
	hash: string;
	password?: string;
	sizes: PageSize[];
}

let seq = 0;

export class RegionRenderer {
	private own: RenderPool | null = null;
	private opened = '';

	constructor(private main: () => { pool: RenderPool | null; hash: string }) {}

	/**
	 * A region of a page, `cssW` wide and up to `cssH` high (CSS px), with the point `yPts`
	 * (points from the page top) `anchor` of the way down. Null if it can't be rendered.
	 */
	async render(doc: RegionDoc, page: number, yPts: number, cssW: number, cssH: number, anchor = 1 / 6): Promise<ImageBitmap | null> {
		const size = doc.sizes[page];
		if (!size || cssW < 10 || cssH < 10) return null;
		const m = this.main();
		let pool = m.pool;
		if (!pool || m.hash !== doc.hash) {
			this.own ??= new RenderPool(1, m.pool?.wasmModule);
			pool = this.own;
			if (this.opened !== doc.hash) {
				const r = await pool.open(doc.hash, { password: doc.password, wantInfo: false });
				if (!r.ok) return null;
				this.opened = doc.hash;
			}
		}
		const dpr = window.devicePixelRatio || 1;
		const scale = Math.round(((cssW * dpr) / size.w) * 1000) / 1000;
		const fullH = Math.floor(size.h * scale);
		const want = Math.round(cssH * dpr);
		const y = Math.round(Math.max(0, Math.min(yPts * scale - want * anchor, fullH - want)));
		const tile = { x: 0, y, w: Math.floor(size.w * scale), h: Math.max(1, Math.min(want, fullH - y)) };
		const res = await pool.render(`${FOREIGN}${doc.hash}|${page}|${scale}|${y}|${++seq}`, doc.hash, { page, rotation: 0, scale, tile }, Prio.Visible);
		return res?.bitmap ?? null;
	}

	terminate() {
		this.own?.terminate();
		this.own = null;
		this.opened = '';
	}
}

/** Draws into a canvas with a caption, in a pane of this page or in a popup window. */
export class HelperView {
	private canvas: HTMLCanvasElement | null = null;
	private caption: HTMLElement | null = null;
	private win: Window | null = null;
	/** The popup was closed by the user. */
	onWindowClosed?: () => void;

	/** Use an element of this page (the helper pane). */
	mountPane(host: HTMLElement) {
		this.closeWindow();
		this.build(host.ownerDocument, host);
		return () => {
			if (this.canvas?.ownerDocument === document) {
				this.canvas = null;
				this.caption = null;
			}
		};
	}

	/**
	 * Open the popup window. It is an about:blank page of this origin, so it inherits the
	 * security policy, and this window draws into it; nothing is loaded from anywhere.
	 */
	popOut(): boolean {
		const w = window.open('', 'vim-pdf-helper', 'popup,width=760,height=920');
		if (!w) return false;
		this.win = w;
		w.document.title = 'Vim PDF — helper';
		const body = w.document.body;
		body.replaceChildren();
		Object.assign(body.style, { margin: '0', background: '#1e1e1e', color: '#e6e6e6', font: '13px system-ui, sans-serif', overflow: 'hidden' });
		this.build(w.document, body);
		w.addEventListener('pagehide', () => {
			if (this.win === w) {
				this.win = null;
				this.canvas = null;
				this.caption = null;
				this.onWindowClosed?.();
			}
		});
		return true;
	}

	closeWindow() {
		const w = this.win;
		this.win = null;
		if (w && !w.closed) w.close();
	}

	get isWindow() {
		return this.win != null && !this.win.closed;
	}

	private build(doc: Document, host: HTMLElement) {
		const caption = doc.createElement('div');
		Object.assign(caption.style, { padding: '4px 8px', font: '12px ui-monospace, monospace', color: '#9a9a9a', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' });
		caption.dataset.testid = 'helper-caption';
		const canvas = doc.createElement('canvas');
		Object.assign(canvas.style, { display: 'block', width: '100%', background: '#fff' });
		canvas.dataset.testid = 'helper-canvas';
		host.replaceChildren(caption, canvas);
		this.caption = caption;
		this.canvas = canvas;
	}

	/** Drawing area in CSS px. */
	size(): { w: number; h: number } {
		const c = this.canvas;
		if (!c) return { w: 0, h: 0 };
		const win = c.ownerDocument.defaultView!;
		const w = c.parentElement?.clientWidth ?? 0;
		const top = c.offsetTop;
		const h = (c.parentElement === c.ownerDocument.body ? win.innerHeight : (c.parentElement?.clientHeight ?? 0)) - top;
		return { w, h: Math.max(0, h) };
	}

	show(bitmap: ImageBitmap | null, caption: string) {
		if (this.caption) this.caption.textContent = caption;
		const c = this.canvas;
		if (!c) return bitmap?.close();
		if (!bitmap) {
			c.width = 0;
			c.height = 0;
			return;
		}
		c.width = bitmap.width;
		c.height = bitmap.height;
		const dpr = c.ownerDocument.defaultView?.devicePixelRatio || 1;
		c.style.height = `${bitmap.height / dpr}px`;
		c.getContext('2d')!.drawImage(bitmap, 0, 0);
		bitmap.close();
	}
}

/** Draw a region bitmap into a canvas sized in CSS px (the overview overlay). */
export function drawInto(canvas: HTMLCanvasElement, bitmap: ImageBitmap) {
	canvas.width = bitmap.width;
	canvas.height = bitmap.height;
	const dpr = window.devicePixelRatio || 1;
	canvas.style.height = `${bitmap.height / dpr}px`;
	canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
	bitmap.close();
}
