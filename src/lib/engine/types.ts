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
	/** [x0, y0, x1, y1] in PDF points from the page's top-left (unrotated). */
	rect: [number, number, number, number];
	/** Zero-based target page for internal links, -1 otherwise. */
	page: number;
	/** Target point on that page, in points from its top-left, when the link names one. */
	x?: number;
	y?: number;
	uri?: string;
}

/** A page's text in reading order, with one box per UTF-16 unit. */
export interface PageText {
	/** Lines end with '\n'; text blocks end with an extra '\n'. */
	text: string;
	/** x0, y0, x1, y1 per unit, in points from the page's top-left (unrotated). */
	boxes: Float32Array;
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

/** Annotations to write into a copy of the document (rectangles in page points, unrotated). */
export interface EmbedRequest {
	highlights: { page: number; rects: [number, number, number, number][]; color: [number, number, number]; text: string }[];
	bookmarks: { page: number; y: number; text: string }[];
}

export interface PdfEngine {
	readonly capabilities: EngineCapabilities;
	/** Open from bytes, or from a Blob read on demand (large files; workers only). */
	open(source: ArrayBuffer | Blob, password?: string): OpenResult;
	info(): DocInfo;
	/** Renders RGBA pixels (opaque, white background). */
	render(req: RenderRequest): { width: number; height: number; pixels: Uint8ClampedArray };
	links(page: number): LinkInfo[];
	/** The page's text with character boxes (empty for a scanned page). */
	text(page: number): PageText;
	/** A copy of the document with annotations added (capabilities.embedAnnotations). */
	embed(req: EmbedRequest): Uint8Array;
	close(): void;
}

export const RENDER_LIMIT_PX = 8192;
