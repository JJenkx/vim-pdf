// The app-owned PDF engine interface. Everything that crosses it is plain data:
// PDF-point coordinates, typed arrays and ImageBitmaps. No engine objects leak out,
// so another engine (PDFium, PDF.js) only needs a new adapter.

/** Width and height of a page in PDF points, after the page's own /Rotate. */
export interface PageSize {
	w: number;
	h: number;
}

export interface OutlineEntry {
	title: string;
	/** Zero-based page index, or -1 if the entry has no in-document target. */
	page: number;
	/** External URI, if the entry links outside the document. */
	uri?: string;
	depth: number;
}

export interface LinkInfo {
	/** [x0, y0, x1, y1] in PDF points. */
	rect: [number, number, number, number];
	/** Zero-based target page for internal links, -1 otherwise. */
	page: number;
	uri?: string;
}

export interface DocInfo {
	pageCount: number;
	sizes: PageSize[];
	/** Pages the engine could not read (malformed); they render as placeholders. */
	broken: number[];
	outline: OutlineEntry[];
	title?: string;
}

export interface RenderRequest {
	page: number;
	/** Device pixels per PDF point. */
	scale: number;
	/** Extra rotation in degrees (0, 90, 180, 270), applied on top of the page's own. */
	rotation: number;
	/** Optional tile, in device pixels of the full page render. */
	tile?: { x: number; y: number; w: number; h: number };
}

/** Optional features an adapter may support; the app turns off what is missing. */
export interface EngineCapabilities {
	embedAnnotations: boolean;
	structuredText: boolean;
	cancellation: boolean;
}

export type OpenResult =
	| { ok: true }
	| { ok: false; reason: 'password' | 'error'; message?: string };

/** Files larger than this are read on demand instead of loaded whole into each worker. */
export const STREAM_THRESHOLD = 64 * 1024 * 1024;

export interface PdfEngine {
	readonly capabilities: EngineCapabilities;
	/** Open from bytes, or from a Blob read on demand (large files; workers only). */
	open(source: ArrayBuffer | Blob, password?: string): OpenResult;
	info(): DocInfo;
	/** Renders RGBA pixels (opaque, white background). */
	render(req: RenderRequest): { width: number; height: number; pixels: Uint8ClampedArray };
	links(page: number): LinkInfo[];
	close(): void;
}

export const RENDER_LIMIT_PX = 8192;
