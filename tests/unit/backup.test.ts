// Export and import merging, against an in-memory IndexedDB.
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
	addBookmark,
	addHighlight,
	db,
	deleteBookmark,
	deleteDocData,
	listBookmarks,
	listHighlights,
	putConfig,
	putDoc,
	putHighlight,
	setMark,
	getDoc,
	getMark,
	type DocRecord,
} from '../../src/lib/storage/db';
import { collect, deletedSince, emptySummary, mergeData, planParts, type BackupData } from '../../src/lib/backup/backup';

const doc = (hash: string, over: Partial<DocRecord> = {}): DocRecord => ({
	hash,
	title: hash,
	fileName: `${hash}.pdf`,
	pageCount: 10,
	size: 1000,
	added: 1,
	lastOpened: 1,
	...over,
});

async function wipe() {
	const d = await db();
	for (const s of ['documents', 'marks', 'history', 'bookmarks', 'highlights', 'portals', 'config', 'deleted'] as const) await d.clear(s);
}

/** Export from "machine A", wipe, set up "machine B", import. */
async function roundTrip(setupB: () => Promise<void>, data: BackupData) {
	await wipe();
	await setupB();
	const sum = emptySummary();
	const skip = await deletedSince(data);
	await mergeData(data, new Set(data.documents.map((d) => d.hash)), skip, sum);
	return sum;
}

describe('backup merge', () => {
	beforeEach(wipe);

	it('brings everything to an empty machine, without local ids or the text index', async () => {
		await putDoc(doc('a', { textDone: true, position: { page: 3, x: 0, y: 10 } }));
		await addHighlight({ hash: 'a', type: 'b', spans: [], rects: [], text: 'hi', created: 5 });
		await addBookmark({ hash: 'a', position: { page: 1, x: 0, y: 0 }, text: 'bm', created: 6 });
		await setMark('a', 'm', { page: 2, x: 0, y: 0 });
		await putConfig('keys_user.config', 'next_page J');
		const data = await collect('test');
		expect(data.highlights[0]).not.toHaveProperty('id');
		expect(data.highlights[0].uid).toMatch(/[0-9a-f-]{36}/);
		expect(data.documents[0]).not.toHaveProperty('textDone');

		const sum = await roundTrip(async () => {}, data);
		expect(sum).toMatchObject({ documents: 1, highlights: 1, bookmarks: 1, marks: 1, config: 1 });
		expect((await getDoc('a'))?.position?.page).toBe(3);
		expect((await getDoc('a'))?.textDone).toBeUndefined();
		expect((await listHighlights('a'))[0].text).toBe('hi');
		expect((await getMark('a', 'm'))?.position.page).toBe(2);

		// Importing the same backup again changes nothing.
		const again = emptySummary();
		await mergeData(data, new Set(['a']), new Set(), again);
		expect(again).toMatchObject({ documents: 0, highlights: 0, bookmarks: 0, marks: 0, config: 0 });
		expect(await listHighlights('a')).toHaveLength(1);
	});

	it('keeps the newer edit of the same highlight', async () => {
		await putDoc(doc('a'));
		const id = await addHighlight({ hash: 'a', type: 'a', spans: [], rects: [], text: 'x', created: 5 });
		const [h] = await listHighlights('a');
		const exported = await collect('test');
		// Machine B has the same highlight, retyped later than the backup.
		const sum = await roundTrip(async () => {
			await putDoc(doc('a'));
			const same = { ...h };
			delete same.id;
			await addHighlight(same);
			const [b] = await listHighlights('a');
			await putHighlight({ ...b, type: 'z' });
		}, exported);
		expect(sum.highlights).toBe(0);
		expect((await listHighlights('a')).map((x) => x.type)).toEqual(['z']);
		expect(id).toBeGreaterThan(0);

		// And the other way: the backup's edit is newer.
		const [b] = await listHighlights('a');
		const newer = { ...exported, highlights: [{ ...exported.highlights[0], type: 'q', updated: Date.now() + 1000 }] };
		const s2 = emptySummary();
		await mergeData(newer, new Set(['a']), new Set(), s2);
		expect(s2.highlights).toBe(1);
		const after = await listHighlights('a');
		expect(after.map((x) => [x.id, x.type])).toEqual([[b.id, 'q']]);
	});

	it('does not bring back what was deleted after the backup, and applies the backup’s deletions', async () => {
		await putDoc(doc('a'));
		await addBookmark({ hash: 'a', position: { page: 1, x: 0, y: 0 }, text: 'keep', created: 1 });
		await addBookmark({ hash: 'a', position: { page: 2, x: 0, y: 0 }, text: 'gone', created: 2 });
		const backup = await collect('test');

		// Here, "gone" is deleted after the backup was made.
		const gone = (await listBookmarks('a')).find((b) => b.text === 'gone')!;
		await deleteBookmark(gone.id!);
		const sum = emptySummary();
		await mergeData(backup, new Set(['a']), new Set(), sum);
		expect(sum.skipped).toBe(1);
		expect((await listBookmarks('a')).map((b) => b.text)).toEqual(['keep']);

		// The other machine deleted "keep": importing its backup deletes it here too.
		const keep = (await listBookmarks('a'))[0];
		const fromOther: BackupData = { ...backup, bookmarks: [], deleted: [{ uid: keep.uid!, kind: 'bookmark', at: Date.now() + 1000 }] };
		const s2 = emptySummary();
		await mergeData(fromOther, new Set(['a']), new Set(), s2);
		expect(s2.removed).toBe(1);
		expect(await listBookmarks('a')).toEqual([]);
	});

	it('a document deleted here after the backup stays deleted, with its annotations', async () => {
		await putDoc(doc('a', { lastOpened: 100 }));
		await addHighlight({ hash: 'a', type: 'a', spans: [], rects: [], text: 'x', created: 5 });
		const backup = await collect('test');
		await deleteDocData('a');
		const skip = await deletedSince(backup);
		expect([...skip]).toEqual(['a']);
		const sum = emptySummary();
		await mergeData(backup, new Set(), skip, sum);
		expect(await getDoc('a')).toBeUndefined();
		expect(await listHighlights('a')).toEqual([]);
		expect(sum.skipped).toBe(1);
	});

	it('marks a document whose PDF is not in the backup as missing, and merges positions by recency', async () => {
		await putDoc(doc('a', { lastOpened: 50, position: { page: 9, x: 0, y: 0 } }));
		await putDoc(doc('b'));
		const backup = await collect('test');
		const sum = await roundTrip(async () => {
			await putDoc(doc('a', { lastOpened: 10, position: { page: 1, x: 0, y: 0 }, password: 'pw' }));
		}, backup);
		expect(sum.documents).toBe(1);
		const a = await getDoc('a');
		expect([a?.position?.page, a?.password]).toEqual([9, 'pw']);
		// roundTrip passes every backup document as stored; without its PDF it is "missing".
		await wipe();
		const s2 = emptySummary();
		await mergeData(backup, new Set(['a']), new Set(), s2);
		expect((await getDoc('b'))?.missing).toBe(true);
		expect((await getDoc('a'))?.missing).toBeUndefined();
	});
});

describe('export parts', () => {
	it('splits PDFs into parts of at most the limit, a larger file alone', () => {
		const docs = [
			{ hash: 'a', size: 300 },
			{ hash: 'b', size: 150 },
			{ hash: 'c', size: 100 },
			{ hash: 'd', size: 900 },
			{ hash: 'e', size: 10 },
		];
		expect(planParts(docs, 500)).toEqual([['a', 'b'], ['c'], ['d'], ['e']]);
		expect(planParts([], 500)).toEqual([[]]);
	});
});
