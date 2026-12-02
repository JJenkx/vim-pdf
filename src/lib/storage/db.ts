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
	bookmarks: { key: number; value: Record<string, unknown> & { hash: string }; indexes: { hash: string } };
	highlights: {
		key: number;
		value: Record<string, unknown> & { hash: string; type: string };
		indexes: { hash: string; type: [string, string] };
	};
	portals: { key: number; value: Record<string, unknown> & { src: string }; indexes: { src: string } };
	history: { key: number; value: HistoryRecord; indexes: { hash: string } };
	text: { key: [string, number]; value: { hash: string; page: number; text: string; boxes: Float32Array } };
	index: { key: [string, string]; value: { hash: string; term: string; data: unknown } };
	config: { key: string; value: ConfigRecord };
}

export const HISTORY_LIMIT = 1000;

let dbp: Promise<IDBPDatabase<Schema>> | null = null;

export function db(): Promise<IDBPDatabase<Schema>> {
	dbp ??= openDB<Schema>('vim-pdf', 1, {
		upgrade(d) {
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
		},
	});
	return dbp;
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
	const tx = d.transaction(['documents', 'marks', 'history', 'text', 'index'], 'readwrite');
	await tx.objectStore('documents').delete(hash);
	for await (const c of tx.objectStore('marks').iterate()) {
		if (c.value.hash === hash || c.value.doc === hash) await c.delete();
	}
	for await (const c of tx.objectStore('history').index('hash').iterate(hash)) await c.delete();
	await tx.objectStore('text').delete(IDBKeyRange.bound([hash, -Infinity], [hash, Infinity]));
	await tx.objectStore('index').delete(IDBKeyRange.bound([hash, ''], [hash, '￿']));
	await tx.done;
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
