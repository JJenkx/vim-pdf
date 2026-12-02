// Backups: one .vimpdf file, a zip holding data.json (every store except the page text
// and the library index, which are rebuilt) and, if chosen, the PDFs as pdfs/<hash>.pdf.
//
// Import merges into what is already here, item by item:
// - documents by hash (the newer reading position wins; a PDF missing here is taken
//   from the backup, or the document is marked "PDF missing" until the file is opened);
// - highlights, bookmarks and portals by their id across machines (uid): the newer edit
//   wins, and an item deleted after the backup was made stays deleted (tombstones);
// - marks by document and letter, settings files by name: the newer one wins;
// - history entries are added if they aren't here yet.
import { makeZip } from 'client-zip';
import {
	db,
	HISTORY_LIMIT,
	itemUid,
	type BookmarkRecord,
	type ConfigRecord,
	type DeletedRecord,
	type DocRecord,
	type HighlightRecord,
	type HistoryRecord,
	type ItemKind,
	type MarkRecord,
	type PortalRecord,
} from '../storage/db';
import { docHandle, storedSize } from '../storage/opfs';
import type { EmbedRequest } from '../engine/types';
import { entryBlob, readZip, type ZipEntry } from './zip-read';

export const FORMAT = 'vim-pdf-backup';
export const VERSION = 1;
/** Firefox and Safari build an export in memory: split one with PDFs into parts of this size. */
export const PART_BYTES = 500 * 1024 * 1024;

export interface BackupData {
	format: typeof FORMAT;
	version: number;
	exported: number;
	app: string;
	documents: DocRecord[];
	marks: MarkRecord[];
	history: HistoryRecord[];
	bookmarks: BookmarkRecord[];
	highlights: HighlightRecord[];
	portals: PortalRecord[];
	config: ConfigRecord[];
	deleted: DeletedRecord[];
}

export interface ImportSummary {
	documents: number;
	pdfs: number;
	highlights: number;
	bookmarks: number;
	portals: number;
	marks: number;
	config: number;
	history: number;
	/** Items here that the backup's deletions removed. */
	removed: number;
	/** Items in the backup that were deleted here after it was made. */
	skipped: number;
	problems: string[];
}

export const emptySummary = (): ImportSummary => ({
	documents: 0,
	pdfs: 0,
	highlights: 0,
	bookmarks: 0,
	portals: 0,
	marks: 0,
	config: 0,
	history: 0,
	removed: 0,
	skipped: 0,
	problems: [],
});

/** Everything to export, read in one transaction. */
export async function collect(app: string): Promise<BackupData> {
	const d = await db();
	const tx = d.transaction(['documents', 'marks', 'history', 'bookmarks', 'highlights', 'portals', 'config', 'deleted'], 'readonly');
	const [documents, marks, history, bookmarks, highlights, portals, config, deleted] = await Promise.all([
		tx.objectStore('documents').getAll(),
		tx.objectStore('marks').getAll(),
		tx.objectStore('history').getAll(),
		tx.objectStore('bookmarks').getAll(),
		tx.objectStore('highlights').getAll(),
		tx.objectStore('portals').getAll(),
		tx.objectStore('config').getAll(),
		tx.objectStore('deleted').getAll(),
	]);
	// Local ids mean nothing on another machine; uids identify items there.
	const strip = <T extends { id?: number }>(kind: ItemKind, list: T[]) =>
		list.map(({ id: _id, ...r }) => ({ ...r, uid: itemUid(kind, r as never) })) as unknown as T[];
	return {
		format: FORMAT,
		version: VERSION,
		exported: Date.now(),
		app,
		// The text index is per machine: rebuilt after import.
		documents: documents.map(({ textDone: _t, textless: _l, ...r }) => r),
		marks,
		history: history.map(({ id: _id, ...r }) => r),
		bookmarks: strip('bookmark', bookmarks),
		highlights: strip('highlight', highlights),
		portals: strip('portal', portals),
		config,
		deleted,
	};
}

/** vim-pdf-backup-YYYY-MM-DD[-partNofM].vimpdf, local date. */
export function backupName(now: number, part?: [number, number]): string {
	const d = new Date(now);
	const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	return `vim-pdf-backup-${day}${part && part[1] > 1 ? `-part${part[0]}of${part[1]}` : ''}.vimpdf`;
}

/** The backup's documents whose PDF is in storage here. */
export async function storedAmong(data: BackupData): Promise<Set<string>> {
	const out = new Set<string>();
	for (const d of data.documents ?? []) if ((await storedSize(d.hash)) >= 0) out.add(d.hash);
	return out;
}

/** Highlights (one entry per page they cover) and bookmarks, as the engine embeds them. */
export function embedRequest(
	highlights: HighlightRecord[],
	bookmarks: BookmarkRecord[],
	colorOf: (type: string) => [number, number, number],
): EmbedRequest {
	const req: EmbedRequest = { highlights: [], bookmarks: [] };
	for (const h of highlights) {
		const byPage = new Map<number, [number, number, number, number][]>();
		for (const r of h.rects) byPage.set(r.page, [...(byPage.get(r.page) ?? []), r.r]);
		for (const [page, rects] of byPage) req.highlights.push({ page, rects, color: colorOf(h.type), text: h.text });
	}
	for (const b of bookmarks) req.bookmarks.push({ page: b.position.page, y: Math.max(0, b.position.y), text: b.text });
	return req;
}

/** Split documents into groups of at most `limit` bytes (a larger one gets a group of its own). */
export function planParts(docs: { hash: string; size: number }[], limit = PART_BYTES): string[][] {
	const parts: string[][] = [];
	let cur: string[] = [];
	let bytes = 0;
	for (const d of docs) {
		if (cur.length && bytes + d.size > limit) {
			parts.push(cur);
			cur = [];
			bytes = 0;
		}
		cur.push(d.hash);
		bytes += d.size;
	}
	if (cur.length || !parts.length) parts.push(cur);
	return parts;
}

/** The zip, streamed: data.json first, then each PDF read from storage as it is written. */
export function exportStream(data: BackupData, pdfs: string[]): ReadableStream<Uint8Array> {
	async function* files() {
		yield { name: 'data.json', input: JSON.stringify(data), lastModified: new Date(data.exported) };
		for (const hash of pdfs) {
			const h = await docHandle(hash);
			if (!h) continue;
			yield { name: `pdfs/${hash}.pdf`, input: await h.getFile() };
		}
	}
	return makeZip(files());
}

export class BackupError extends Error {}

/** Open a backup file: its data and the PDFs it holds, by hash. */
export async function readBackup(file: Blob): Promise<{ data: BackupData; pdfs: Map<string, ZipEntry> }> {
	let entries: ZipEntry[];
	try {
		entries = await readZip(file);
	} catch (e) {
		throw new BackupError(`not a Vim PDF backup (${e instanceof Error ? e.message : String(e)})`);
	}
	const json = entries.find((e) => e.name === 'data.json');
	if (!json) throw new BackupError('not a Vim PDF backup (no data.json)');
	let data: BackupData;
	try {
		data = JSON.parse(await (await entryBlob(file, json)).text()) as BackupData;
	} catch {
		throw new BackupError('the backup’s data.json is damaged');
	}
	if (data?.format !== FORMAT) throw new BackupError('not a Vim PDF backup');
	if (data.version > VERSION) throw new BackupError(`made by a newer version of Vim PDF (${data.app}): update the app first`);
	const pdfs = new Map<string, ZipEntry>();
	for (const e of entries) {
		const m = /^pdfs\/([0-9a-f]{64})\.pdf$/.exec(e.name);
		if (m) pdfs.set(m[1], e);
	}
	return { data, pdfs };
}

export { entryBlob };

const changed = (r: { updated?: number; created: number }) => r.updated ?? r.created;

/**
 * Documents in the backup that were deleted here after it was made: they, and their
 * annotations, are not brought back.
 */
export async function deletedSince(data: BackupData): Promise<Set<string>> {
	const d = await db();
	const out = new Set<string>();
	for (const doc of data.documents) {
		if (await d.get('documents', doc.hash)) continue;
		const t = await d.get('deleted', itemUid('doc', { hash: doc.hash, created: 0 }));
		if (t && t.at >= doc.lastOpened) out.add(doc.hash);
	}
	return out;
}

/**
 * Merge a backup's records. `stored`: documents whose PDF is now in storage (from this
 * backup or already here). One transaction, so a failure leaves nothing half-merged.
 */
export async function mergeData(data: BackupData, stored: Set<string>, skipDocs: Set<string>, sum: ImportSummary) {
	const d = await db();
	const tx = d.transaction(['documents', 'marks', 'history', 'bookmarks', 'highlights', 'portals', 'config', 'deleted'], 'readwrite');
	const tombs = new Map((await tx.objectStore('deleted').getAll()).map((t) => [t.uid, t]));

	for (const imp of data.documents ?? []) {
		if (skipDocs.has(imp.hash)) {
			sum.skipped++;
			continue;
		}
		const local = await tx.objectStore('documents').get(imp.hash);
		if (!local) {
			await tx.objectStore('documents').put({ ...imp, textDone: undefined, textless: undefined, missing: stored.has(imp.hash) ? undefined : true });
			sum.documents++;
			continue;
		}
		const merged: DocRecord = { ...local };
		if (imp.lastOpened > local.lastOpened) {
			merged.position = imp.position;
			merged.zoom = imp.zoom;
			merged.lastOpened = imp.lastOpened;
		}
		merged.password ??= imp.password;
		merged.sizes ??= imp.sizes;
		merged.outline ??= imp.outline;
		if (local.missing && stored.has(imp.hash)) merged.missing = undefined;
		await tx.objectStore('documents').put(merged);
	}

	// Deletions made on the other machine remove the same items here, unless changed since.
	type Store = 'bookmarks' | 'highlights' | 'portals';
	const stores: [Store, Exclude<ItemKind, 'doc'>][] = [
		['highlights', 'highlight'],
		['bookmarks', 'bookmark'],
		['portals', 'portal'],
	];
	const locals = new Map<Store, Map<string, HighlightRecord | BookmarkRecord | PortalRecord>>();
	for (const [store, kind] of stores) {
		const all = (await tx.objectStore(store).getAll()) as (HighlightRecord | BookmarkRecord | PortalRecord)[];
		locals.set(store, new Map(all.map((r) => [itemUid(kind, r as never), r])));
	}
	for (const t of data.deleted ?? []) {
		if (t.kind === 'doc') continue; // never delete a document (and its PDF) because another machine did
		const store = stores.find(([, k]) => k === t.kind)?.[0];
		if (!store) continue;
		const loc = locals.get(store)!.get(t.uid);
		if (loc && changed(loc) <= t.at) {
			await tx.objectStore(store).delete(loc.id!);
			locals.get(store)!.delete(t.uid);
			sum.removed++;
		}
		const mine = tombs.get(t.uid);
		if (!mine || mine.at < t.at) {
			await tx.objectStore('deleted').put(t);
			tombs.set(t.uid, t);
		}
	}

	const items: [Store, Exclude<ItemKind, 'doc'>, (HighlightRecord | BookmarkRecord | PortalRecord)[], 'highlights' | 'bookmarks' | 'portals'][] = [
		['highlights', 'highlight', data.highlights ?? [], 'highlights'],
		['bookmarks', 'bookmark', data.bookmarks ?? [], 'bookmarks'],
		['portals', 'portal', data.portals ?? [], 'portals'],
	];
	for (const [store, kind, list, counter] of items) {
		const byUid = locals.get(store)!;
		for (const imp of list) {
			const owner = 'src' in imp ? imp.src : imp.hash;
			if (skipDocs.has(owner) || ('dst' in imp && skipDocs.has(imp.dst))) continue;
			const uid = itemUid(kind, imp as never);
			const tomb = tombs.get(uid);
			if (tomb && tomb.at >= changed(imp)) {
				sum.skipped++;
				continue;
			}
			const { id: _id, ...rest } = imp;
			const loc = byUid.get(uid);
			if (!loc) {
				await tx.objectStore(store).add({ ...rest, uid } as never);
				sum[counter]++;
			} else if (changed(imp) > changed(loc)) {
				await tx.objectStore(store).put({ ...rest, uid, id: loc.id } as never);
				sum[counter]++;
			}
		}
	}

	for (const imp of data.marks ?? []) {
		if (skipDocs.has(imp.doc)) continue;
		const local = await tx.objectStore('marks').get([imp.hash, imp.letter]);
		if (!local || imp.updated > local.updated) {
			await tx.objectStore('marks').put(imp);
			sum.marks++;
		}
	}

	const seen = new Set((await tx.objectStore('history').getAll()).map((h) => `${h.hash}|${h.t}`));
	const grown = new Set<string>();
	for (const imp of [...(data.history ?? [])].sort((a, b) => a.t - b.t)) {
		if (skipDocs.has(imp.hash) || seen.has(`${imp.hash}|${imp.t}`)) continue;
		const { id: _id, ...rest } = imp;
		await tx.objectStore('history').add(rest);
		grown.add(imp.hash);
		sum.history++;
	}
	// Keep each document's newest entries by time (imported ones have new, higher ids).
	for (const hash of grown) {
		const all = await tx.objectStore('history').index('hash').getAll(hash);
		if (all.length <= HISTORY_LIMIT) continue;
		all.sort((a, b) => a.t - b.t);
		for (const h of all.slice(0, all.length - HISTORY_LIMIT)) await tx.objectStore('history').delete(h.id!);
	}

	for (const imp of data.config ?? []) {
		const local = await tx.objectStore('config').get(imp.name);
		if (!local || imp.updated > local.updated) {
			await tx.objectStore('config').put(imp);
			sum.config++;
		}
	}
	await tx.done;
}

/** "3 documents (2 PDFs), 12 highlights, …" */
export function describeSummary(s: ImportSummary): string {
	const parts: string[] = [];
	const n = (k: number, one: string, many = `${one}s`) => k && parts.push(`${k} ${k === 1 ? one : many}`);
	n(s.documents, 'document');
	if (s.pdfs) parts.push(`${s.pdfs} PDF${s.pdfs === 1 ? '' : 's'}`);
	n(s.highlights, 'highlight');
	n(s.bookmarks, 'bookmark');
	n(s.portals, 'portal');
	n(s.marks, 'mark');
	n(s.config, 'settings file');
	let out = parts.length ? `Imported ${parts.join(', ')}` : 'Nothing new to import';
	if (s.removed) out += `; ${s.removed} deleted as on the other machine`;
	if (s.skipped) out += `; ${s.skipped} deleted here since the backup, not restored`;
	if (s.problems.length) out += `. Problems: ${s.problems.join('; ')}`;
	return out;
}
