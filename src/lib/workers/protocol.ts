import type { DocInfo, LinkInfo, RenderRequest } from '../engine/types';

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
