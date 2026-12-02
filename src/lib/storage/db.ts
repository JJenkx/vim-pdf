// IndexedDB: everything except PDF bytes, keyed by the SHA-256 of the file's contents,
// so marks follow a document even if it is renamed or opened from somewhere else.
// Every change is its own small transaction; there is no save step.

import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { OutlineEntry, PageSize } from '../engine/types';
import type { Position } from '../viewer/layout';

export interface DocRecord {
	hash: string;
	title: string;
	fileName: string;
	pageCount: number;
	size: number;
	added: number;
	lastOpened: number;
	position?: Position;
	zoom?: number;
	sizes?: PageSize[];
	outline?: OutlineEntry[];
	/** Stored unencrypted, by decision (see the plan). */
	password?: string;
	/** Text extraction finished for every page (search and the library index are complete). */
	textDone?: boolean;
	/** Pages with no text layer (scanned); flagged in the library when most pages are. */
	textless?: number;
	/** Imported from a backup without its PDF: open the file once to attach it. */
	missing?: boolean;
}

/**
 * Highlights, bookmarks and portals carry a stable id across machines (`uid`) and the
 * time of their last change (`updated`), so an import can merge them: the newer edit
 * of the same item wins, and a deletion (a tombstone in `deleted`) keeps an older copy
 * from coming back.
 */
interface Mergeable {
	uid?: string;
	updated?: number;
}

export type ItemKind = 'highlight' | 'bookmark' | 'portal' | 'doc';

/** A deletion, remembered so that importing an older backup doesn't bring it back. */
export interface DeletedRecord {
	uid: string;
	kind: ItemKind;
	at: number;
}

/** A range of characters on one page, in the page's raw text (end exclusive). */
export interface TextSpan {
	page: number;
	start: number;
	end: number;
}

export interface BookmarkRecord extends Mergeable {
	id?: number;
	hash: string;
	position: Position;
	text: string;
	created: number;
}

export interface HighlightRecord extends Mergeable {
	id?: number;
	hash: string;
	/** Highlight type, a-z; each has a colour (prefs). */
	type: string;
	spans: TextSpan[];
	/** Rectangles per page, x0 y0 x1 y1 in points from the page's top-left (unrotated). */
	rects: { page: number; r: [number, number, number, number] }[];
	text: string;
	created: number;
}

export interface PortalRecord extends Mergeable {
	id?: number;
	/** Source document and position. */
	src: string;
	srcPos: Position;
	dst: string;
	dstPos: Position;
	dstZoom?: number;
	created: number;
}

export interface TextRecord {
	hash: string;
	page: number;
	text: string;
}

/** Library index: the pages of one document containing one term. */
export interface IndexRecord {
	hash: string;
	term: string;
	pages: Uint32Array;
}

export interface MarkRecord {
	/** Document hash; "*" for global (uppercase) marks. */
	hash: string;
	letter: string;
	position: Position;
	/** Target document for global marks. */
	doc: string;
	updated: number;
}

export interface HistoryRecord {
	id?: number;
	hash: string;
	position: Position;
	t: number;
}

export interface ConfigRecord {
	name: string;
	text: string;
	updated: number;
}

interface Schema extends DBSchema {
	documents: { key: string; value: DocRecord; indexes: { lastOpened: number } };
	marks: { key: [string, string]; value: MarkRecord };
	bookmarks: { key: number; value: BookmarkRecord; indexes: { hash: string } };
	highlights: { key: number; value: HighlightRecord; indexes: { hash: string; type: [string, string] } };
	portals: { key: number; value: PortalRecord; indexes: { src: string } };
	history: { key: number; value: HistoryRecord; indexes: { hash: string } };
	text: { key: [string, number]; value: TextRecord };
	index: { key: [string, string]; value: IndexRecord; indexes: { term: string } };
	config: { key: string; value: ConfigRecord };
	deleted: { key: string; value: DeletedRecord };
}

export const HISTORY_LIMIT = 1000;

let dbp: Promise<IDBPDatabase<Schema>> | null = null;

export function db(): Promise<IDBPDatabase<Schema>> {
	dbp ??= openDB<Schema>('vim-pdf', 3, {
		upgrade(d, oldVersion, _newVersion, tx) {
			if (oldVersion < 1) createV1(d);
			// v2: look up the library index by term.
			if (oldVersion < 2) tx.objectStore('index').createIndex('term', 'term');
			// v3: deletions, for merging imports.
			if (oldVersion < 3) d.createObjectStore('deleted', { keyPath: 'uid' });
		},
	});
	return dbp;
}

function createV1(d: IDBPDatabase<Schema>) {
	const docs = d.createObjectStore('documents', { keyPath: 'hash' });
	docs.createIndex('lastOpened', 'lastOpened');
	d.createObjectStore('marks', { keyPath: ['hash', 'letter'] });
	d.createObjectStore('bookmarks', { keyPath: 'id', autoIncrement: true }).createIndex('hash', 'hash');
	const hl = d.createObjectStore('highlights', { keyPath: 'id', autoIncrement: true });
	hl.createIndex('hash', 'hash');
	hl.createIndex('type', ['hash', 'type']);
	d.createObjectStore('portals', { keyPath: 'id', autoIncrement: true }).createIndex('src', 'src');
	d.createObjectStore('history', { keyPath: 'id', autoIncrement: true }).createIndex('hash', 'hash');
	d.createObjectStore('text', { keyPath: ['hash', 'page'] });
	d.createObjectStore('index', { keyPath: ['hash', 'term'] });
	d.createObjectStore('config', { keyPath: 'name' });
}

// ---------------------------------------------------------------- documents

export async function getDoc(hash: string) {
	return (await db()).get('documents', hash);
}

export async function putDoc(rec: DocRecord) {
	await (await db()).put('documents', rec);
}

export async function updateDoc(hash: string, patch: Partial<DocRecord>) {
	const d = await db();
	const tx = d.transaction('documents', 'readwrite');
	const cur = await tx.store.get(hash);
	if (cur) await tx.store.put({ ...cur, ...patch });
	await tx.done;
}

/** Most recently opened first. */
export async function listDocs(): Promise<DocRecord[]> {
	const all = await (await db()).getAllFromIndex('documents', 'lastOpened');
	return all.reverse();
}

export async function deleteDocData(hash: string) {
	const d = await db();
	const tx = d.transaction(['documents', 'marks', 'history', 'text', 'index', 'bookmarks', 'highlights', 'portals', 'deleted'], 'readwrite');
	await tx.objectStore('documents').delete(hash);
	await tx.objectStore('deleted').put({ uid: itemUid('doc', { hash, created: 0 }), kind: 'doc', at: Date.now() });
	for await (const c of tx.objectStore('marks').iterate()) {
		if (c.value.hash === hash || c.value.doc === hash) await c.delete();
	}
	for await (const c of tx.objectStore('history').index('hash').iterate(hash)) await c.delete();
	await tx.objectStore('text').delete(IDBKeyRange.bound([hash, -Infinity], [hash, Infinity]));
	await tx.objectStore('index').delete(IDBKeyRange.bound([hash, ''], [hash, '￿']));
	for await (const c of tx.objectStore('bookmarks').index('hash').iterate(hash)) await c.delete();
	for await (const c of tx.objectStore('highlights').index('hash').iterate(hash)) await c.delete();
	for await (const c of tx.objectStore('portals').index('src').iterate(hash)) await c.delete();
	// Portals from other documents into this one lose their target.
	for await (const c of tx.objectStore('portals').iterate()) if (c.value.dst === hash) await c.delete();
	await tx.done;
}

// ---------------------------------------------------------------- text and library index

export async function getTexts(hash: string): Promise<TextRecord[]> {
	return (await db()).getAll('text', IDBKeyRange.bound([hash, -Infinity], [hash, Infinity]));
}

export async function putTexts(records: TextRecord[]) {
	const tx = (await db()).transaction('text', 'readwrite');
	for (const r of records) void tx.store.put(r);
	await tx.done;
}

/** Add index records (one transaction; callers batch large sets). */
export async function putIndexRecords(records: IndexRecord[]) {
	const tx = (await db()).transaction('index', 'readwrite');
	for (const r of records) void tx.store.put(r);
	await tx.done;
}

/** Index records for a term, or every term starting with it. */
export async function lookupTerm(term: string, prefix: boolean): Promise<IndexRecord[]> {
	const range = prefix ? IDBKeyRange.bound(term, term + '\uffff') : IDBKeyRange.only(term);
	return (await db()).getAllFromIndex('index', 'term', range);
}

// ---------------------------------------------------------------- bookmarks, highlights, portals

/** The id that identifies an item on every machine (older items: derived from their creation). */
export function itemUid(kind: ItemKind, rec: { uid?: string; hash?: string; src?: string; created: number }): string {
	if (kind === 'doc') return `doc:${rec.hash}`;
	return rec.uid ?? `${kind}:${rec.hash ?? rec.src}:${rec.created}`;
}

function stamp<T extends Mergeable & { created: number }>(rec: T): T {
	rec.uid ??= crypto.randomUUID();
	rec.updated ??= rec.created;
	return rec;
}

/** Delete an item and remember the deletion, in one transaction. */
async function deleteItem(store: 'bookmarks' | 'highlights' | 'portals', kind: ItemKind, id: number) {
	const tx = (await db()).transaction([store, 'deleted'], 'readwrite');
	const rec = await tx.objectStore(store).get(id);
	if (rec) {
		await tx.objectStore(store).delete(id);
		await tx.objectStore('deleted').put({ uid: itemUid(kind, rec), kind, at: Date.now() });
	}
	await tx.done;
}

export async function addBookmark(rec: BookmarkRecord): Promise<number> {
	return (await db()).add('bookmarks', stamp(rec));
}

export async function listBookmarks(hash?: string): Promise<BookmarkRecord[]> {
	const d = await db();
	return hash ? d.getAllFromIndex('bookmarks', 'hash', hash) : d.getAll('bookmarks');
}

export async function deleteBookmark(id: number) {
	await deleteItem('bookmarks', 'bookmark', id);
}

export async function addHighlight(rec: HighlightRecord): Promise<number> {
	return (await db()).add('highlights', stamp(rec));
}

export async function listHighlights(hash?: string): Promise<HighlightRecord[]> {
	const d = await db();
	return hash ? d.getAllFromIndex('highlights', 'hash', hash) : d.getAll('highlights');
}

/** Save a changed highlight (the change time is recorded for merging). */
export async function putHighlight(rec: HighlightRecord) {
	rec.uid ??= itemUid('highlight', rec);
	rec.updated = Date.now();
	await (await db()).put('highlights', rec);
}

export async function deleteHighlight(id: number) {
	await deleteItem('highlights', 'highlight', id);
}

export async function addPortal(rec: PortalRecord): Promise<number> {
	return (await db()).add('portals', stamp(rec));
}

/** Save a changed portal (the change time is recorded for merging). */
export async function putPortal(rec: PortalRecord) {
	rec.uid ??= itemUid('portal', rec);
	rec.updated = Date.now();
	await (await db()).put('portals', rec);
}

export async function listPortals(hash?: string): Promise<PortalRecord[]> {
	const d = await db();
	return hash ? d.getAllFromIndex('portals', 'src', hash) : d.getAll('portals');
}

export async function deletePortal(id: number) {
	await deleteItem('portals', 'portal', id);
}

/** Forget a document's deletion (it was opened again). */
export async function undeleteDoc(hash: string) {
	await (await db()).delete('deleted', itemUid('doc', { hash, created: 0 }));
}

// ---------------------------------------------------------------- marks

/** Lowercase marks belong to the document; uppercase marks are global (Sioyek semantics). */
export function isGlobalMark(letter: string) {
	return letter !== letter.toLowerCase();
}

export async function setMark(doc: string, letter: string, position: Position) {
	const hash = isGlobalMark(letter) ? '*' : doc;
	await (await db()).put('marks', { hash, letter, position, doc, updated: Date.now() });
}

export async function getMark(doc: string, letter: string): Promise<MarkRecord | undefined> {
	return (await db()).get('marks', [isGlobalMark(letter) ? '*' : doc, letter]);
}

/** Marks usable from this document: its own plus every global mark. */
export async function listMarks(doc: string): Promise<MarkRecord[]> {
	const d = await db();
	const own = await d.getAll('marks', IDBKeyRange.bound([doc, ''], [doc, '￿']));
	const global = await d.getAll('marks', IDBKeyRange.bound(['*', ''], ['*', '￿']));
	return [...own, ...global];
}

// ---------------------------------------------------------------- history

export async function pushHistory(hash: string, position: Position) {
	const d = await db();
	const tx = d.transaction('history', 'readwrite');
	await tx.store.add({ hash, position, t: Date.now() });
	const keys = await tx.store.index('hash').getAllKeys(hash);
	if (keys.length > HISTORY_LIMIT) {
		for (const k of keys.slice(0, keys.length - HISTORY_LIMIT)) await tx.store.delete(k);
	}
	await tx.done;
}

export async function recentHistory(limit = 200): Promise<HistoryRecord[]> {
	const d = await db();
	const out: HistoryRecord[] = [];
	let c = await d.transaction('history').store.openCursor(null, 'prev');
	while (c && out.length < limit) {
		out.push(c.value);
		c = await c.continue();
	}
	return out.reverse();
}

// ---------------------------------------------------------------- config

export async function getConfig(name: string): Promise<string | undefined> {
	return (await (await db()).get('config', name))?.text;
}

export async function putConfig(name: string, text: string) {
	await (await db()).put('config', { name, text, updated: Date.now() });
}
