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
}

export async function storageEstimate(): Promise<{ usage: number; quota: number } | null> {
	if (!navigator.storage?.estimate) return null;
	const e = await navigator.storage.estimate();
	return { usage: e.usage ?? 0, quota: e.quota ?? 0 };
}
