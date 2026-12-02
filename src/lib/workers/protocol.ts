import type { DocInfo, EmbedRequest, LinkInfo, RenderRequest } from '../engine/types';
import type { Box } from '../viewer/margins';

/**
 * `share`: post the compiled module back (the first render worker), for the others.
 * `module`: a module compiled by another worker, to instantiate instead of compiling.
 */
export type ToRender =
	| { t: 'init'; wasmUrl: string; share?: boolean; module?: WebAssembly.Module | null }
	| { t: 'open'; id: number; hash: string; password?: string; wantInfo: boolean }
	| {
			t: 'render';
			id: number;
			hash: string;
			req: RenderRequest;
			/** Save the result in the OPFS preview cache. */
			preview?: boolean;
			/** Try the OPFS preview cache first. */
			cached?: boolean;
	  }
	| { t: 'links'; id: number; hash: string; page: number }
	| { t: 'close'; hash: string }
	/** A copy with annotations embedded, made with an engine of its own. */
	| { t: 'embed'; id: number; hash: string; password?: string; req: EmbedRequest }

export type FromRender =
	| { t: 'ready' }
	| { t: 'module'; module: WebAssembly.Module | null }
	| { t: 'opened'; id: number; ok: true; info?: DocInfo }
	| { t: 'opened'; id: number; ok: false; reason: 'password' | 'error' | 'missing'; message?: string }
	/** `box`: the content box in pixels, measured for previews (null: blank page). */
	| { t: 'rendered'; id: number; bitmap: ImageBitmap; ms: number; box?: Box | null }
	| { t: 'links'; id: number; links: LinkInfo[] }
	| { t: 'embedded'; id: number; bytes: Uint8Array }
	| { t: 'error'; id: number; message: string }

export type ToHash = { t: 'import'; id: number; file: File };
export type FromHash =
	| { t: 'imported'; id: number; hash: string; size: number; existed: boolean; ms: number }
	| { t: 'error'; id: number; message: string };

// ---------------------------------------------------------------- text worker

export interface LibraryHit {
	hash: string;
	/** Pages where every term occurs, first 50. */
	pages: number[];
	/** Number of such pages. */
	count: number;
}

export interface LibraryNoteHit {
	kind: 'highlight' | 'bookmark';
	hash: string;
	id: number;
	page: number;
	text: string;
}

export type ToText =
	| { t: 'init'; wasmUrl: string; module?: WebAssembly.Module | null }
	| { t: 'open'; hash: string; password?: string; pageCount: number; start: number }
	/** Read another library document's text when the open one is done. */
	| { t: 'background'; hash: string; password?: string; pageCount: number; start: number }
	| { t: 'close' }
	| { t: 'page'; id: number; page: number }
	/** `near`: send the first match at or after this page at once, then all of them. */
	| { t: 'search'; id: number; query: string; regex: boolean; from?: number; to?: number; near?: number }
	| { t: 'cancel'; id: number }
	/** One-shot regex searches (smart jump targets): matches for each pattern. */
	| { t: 'find'; id: number; patterns: string[]; limit: number }
	| { t: 'library'; id: number; query: string }
	| { t: 'forget'; hash: string };

export type FromText =
	| { t: 'ready' }
	| {
			t: 'progress';
			hash: string;
			known: number;
			total: number;
			done: boolean;
			textless: number;
			background: boolean;
			/** The document couldn't be opened (missing file, wrong password). */
			failed: boolean;
	  }
	| { t: 'page'; id: number; page: number; text: string; boxes: Float32Array; links: LinkInfo[] }
	| { t: 'found'; id: number; packed: Int32Array[] }
	/** Matches as (page, start, end) triples, transferred rather than copied. */
	| { t: 'hits'; id: number; packed: Int32Array; complete: boolean }
	| { t: 'library'; id: number; docs: LibraryHit[]; notes: LibraryNoteHit[]; ms: number }
	| { t: 'error'; id: number; message: string };
