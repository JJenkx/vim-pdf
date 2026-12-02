import type { DocInfo, LinkInfo, RenderRequest } from '../engine/types';
import type { Hit } from '../text/doctext';

export type ToRender =
	| { t: 'init'; wasmUrl: string }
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

export type FromRender =
	| { t: 'ready' }
	| { t: 'opened'; id: number; ok: true; info?: DocInfo }
	| { t: 'opened'; id: number; ok: false; reason: 'password' | 'error' | 'missing'; message?: string }
	| { t: 'rendered'; id: number; bitmap: ImageBitmap; ms: number }
	| { t: 'links'; id: number; links: LinkInfo[] }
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
	| { t: 'init'; wasmUrl: string }
	| { t: 'open'; hash: string; password?: string; pageCount: number; start: number }
	| { t: 'close' }
	| { t: 'page'; id: number; page: number }
	| { t: 'search'; id: number; query: string; regex: boolean; from?: number; to?: number }
	| { t: 'cancel'; id: number }
	| { t: 'library'; id: number; query: string }
	| { t: 'forget'; hash: string };

export type FromText =
	| { t: 'ready' }
	| { t: 'progress'; hash: string; known: number; total: number; done: boolean; textless: number }
	| { t: 'page'; id: number; page: number; text: string; boxes: Float32Array }
	| { t: 'hits'; id: number; hits: Hit[]; complete: boolean }
	| { t: 'library'; id: number; docs: LibraryHit[]; notes: LibraryNoteHit[]; ms: number }
	| { t: 'error'; id: number; message: string };
