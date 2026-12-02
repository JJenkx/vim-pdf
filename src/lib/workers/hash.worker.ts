/// <reference lib="webworker" />
// Import worker: hashes an opened file with streaming SHA-256 (hash-wasm, because
// crypto.subtle can't hash a stream), then copies it into OPFS as /docs/<hash>.pdf.
// Opening the same file twice never stores it twice.
import { createSHA256 } from 'hash-wasm';
import { docHandle, storageRefusal, storedSize } from '../storage/opfs';
import type { FromHash, ToHash } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

async function hashFile(file: File): Promise<string> {
	const h = await createSHA256();
	h.init();
	const reader = file.stream().getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		h.update(value);
	}
	return h.digest('hex');
}

async function copyIn(file: File, hash: string) {
	const handle = await docHandle(hash, true);
	if (!handle) throw new Error(await storageRefusal());
	// Sync access handles are the fast path in workers (Chrome, Firefox, Safari 15.2+).
	const access = await handle.createSyncAccessHandle();
	try {
		access.truncate(0);
		let at = 0;
		const reader = file.stream().getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			at += access.write(value, { at });
		}
		access.flush();
	} finally {
		access.close();
	}
}

self.onmessage = async (ev: MessageEvent<ToHash>) => {
	const m = ev.data;
	const t0 = performance.now();
	try {
		const hash = await hashFile(m.file);
		// A size mismatch means an earlier copy was interrupted; write it again.
		const existed = (await storedSize(hash)) === m.file.size;
		if (!existed) await copyIn(m.file, hash);
		const msg: FromHash = { t: 'imported', id: m.id, hash, size: m.file.size, existed, ms: performance.now() - t0 };
		self.postMessage(msg);
	} catch (e) {
		const msg: FromHash = { t: 'error', id: m.id, message: e instanceof Error ? e.message : String(e) };
		self.postMessage(msg);
	}
};
