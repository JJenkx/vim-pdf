// Origin Private File System layout:
//   /docs/<sha256>.pdf      the stored copy of each opened PDF
// Works on the main thread and in workers.

async function dir(name: string): Promise<FileSystemDirectoryHandle> {
	const root = await navigator.storage.getDirectory();
	return root.getDirectoryHandle(name, { create: true });
}

export async function docHandle(hash: string, create = false): Promise<FileSystemFileHandle | null> {
	try {
		return await (await dir('docs')).getFileHandle(`${hash}.pdf`, { create });
	} catch {
		return null;
	}
}

/** Whole bytes for small files; the File itself (read on demand) for large ones. */
export async function readDocSource(hash: string, streamAbove: number): Promise<ArrayBuffer | Blob | null> {
	const h = await docHandle(hash);
	if (!h) return null;
	const f = await h.getFile();
	return f.size > streamAbove ? f : f.arrayBuffer();
}

/** Why OPFS is unusable here, for messages (it throws in private windows, for example). */
export async function storageRefusal(): Promise<string> {
	try {
		await navigator.storage.getDirectory();
		return 'the browser refused to create the file';
	} catch (e) {
		return `this browser isn't letting the app store files (${e instanceof Error ? e.name : String(e)}). Private windows usually don't allow it: use a normal window`;
	}
}

export async function storedSize(hash: string): Promise<number> {
	const h = await docHandle(hash);
	return h ? (await h.getFile()).size : -1;
}

export async function deleteDoc(hash: string): Promise<void> {
	try {
		await (await dir('docs')).removeEntry(`${hash}.pdf`);
	} catch {
		/* already gone */
	}
	try {
		await (await dir('previews')).removeEntry(hash, { recursive: true });
	} catch {
		/* none cached */
	}
}

// Preview tier cache: /previews/<hash>/<rotation>-<scale>-<page>.webp (about 20 KB each).

function previewName(page: number, rotation: number, scale: number) {
	return `${rotation}-${scale.toFixed(3)}-${page}.webp`;
}

export async function readPreview(hash: string, page: number, rotation: number, scale: number): Promise<Blob | null> {
	try {
		const d = await (await dir('previews')).getDirectoryHandle(hash);
		const f = await (await d.getFileHandle(previewName(page, rotation, scale))).getFile();
		return f.size ? f : null;
	} catch {
		return null;
	}
}

/** Write a preview unless one is stored (workers only: uses a sync access handle). */
export async function writePreview(hash: string, page: number, rotation: number, scale: number, encode: () => Promise<Blob>) {
	const d = await (await dir('previews')).getDirectoryHandle(hash, { create: true });
	const name = previewName(page, rotation, scale);
	try {
		if ((await (await d.getFileHandle(name)).getFile()).size) return;
	} catch {
		/* not stored yet */
	}
	const blob = await encode();
	const fh = await d.getFileHandle(name, { create: true });
	const bytes = new Uint8Array(await blob.arrayBuffer());
	const h = await fh.createSyncAccessHandle();
	try {
		h.truncate(0);
		h.write(bytes, { at: 0 });
		h.flush();
	} finally {
		h.close();
	}
}

export async function storageEstimate(): Promise<{ usage: number; quota: number } | null> {
	if (!navigator.storage?.estimate) return null;
	const e = await navigator.storage.estimate();
	return { usage: e.usage ?? 0, quota: e.quota ?? 0 };
}
