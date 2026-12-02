/// <reference lib="webworker" />
// Text worker: extracts every page's text once (from the current page outward, at low
// priority), stores it in IndexedDB, builds the document's library-index records, and
// answers searches. Character boxes aren't stored; they are extracted again on request
// (a few milliseconds a page) for selection and match highlighting.
// When the open document is done, it reads other library documents in the background
// (one at a time, with a second engine) so library search covers them too.
import { loadMupdf, MupdfEngine } from '../engine/mupdf-adapter';
import { STREAM_THRESHOLD } from '../engine/types';
import { DocText, packHits, SearchError, type Hit } from '../text/doctext';
import { normalize, tokenize } from '../text/normalize';
import { readDocSource } from '../storage/opfs';
import {
	getDoc,
	getTexts,
	listBookmarks,
	listDocs,
	listHighlights,
	lookupTerm,
	putIndexRecords,
	putTexts,
	updateDoc,
	type IndexRecord,
	type TextRecord,
} from '../storage/db';
import type { FromText, LibraryHit, LibraryNoteHit, ToText } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

let markReady!: () => void;
const ready = new Promise<void>((r) => (markReady = r));
let engine: MupdfEngine | null = null;
let bgEngine: MupdfEngine | null = null;

interface Current {
	/** The open document (searches, page requests) or one indexed in the background. */
	background: boolean;
	hash: string;
	password?: string;
	doc: DocText;
	/** Pages left to extract, nearest to the reading position first. */
	todo: number[];
	textless: number;
	opening: Promise<boolean> | null;
	unsaved: TextRecord[];
	/** The search to re-run as more pages arrive. */
	search: Extract<ToText, { t: 'search' }> | null;
	/** Stored pages are still being loaded from IndexedDB. */
	loading: boolean;
}
let cur: Current | null = null;
let bg: Current | null = null;

const engineFor = (c: Current) => (c.background ? bgEngine! : engine!);
const live = (c: Current) => (c.background ? bg === c : cur === c);

function post(m: FromText, transfer: Transferable[] = []) {
	self.postMessage(m, transfer);
}

function ensureEngine(c: Current): Promise<boolean> {
	// One open per document, shared by extraction steps and page requests.
	c.opening ??= (async () => {
		await ready;
		const src = await readDocSource(c.hash, STREAM_THRESHOLD);
		if (!src || !live(c)) return false;
		return engineFor(c).open(src, c.password).ok;
	})();
	return c.opening;
}

function isTextless(text: string) {
	return text.replace(/\s/g, '').length < 20;
}

function progress(c: Current, failed = false) {
	post({
		t: 'progress',
		hash: c.hash,
		known: c.doc.known,
		total: c.doc.pageCount,
		done: c.todo.length === 0,
		textless: c.textless,
		background: c.background,
		failed,
	});
}

async function open(m: Extract<ToText, { t: 'open' | 'background' }>) {
	const background = m.t === 'background';
	if (background) closeBackground();
	else close();
	// The open document is never also read in the background.
	if (!background && bg?.hash === m.hash) closeBackground();
	const c: Current = {
		background,
		hash: m.hash,
		password: m.password,
		doc: new DocText(m.pageCount),
		todo: [],
		textless: 0,
		opening: null,
		unsaved: [],
		search: null,
		loading: true,
	};
	if (background) bg = c;
	else cur = c;
	const stored = await getTexts(m.hash);
	for (let i = 0; i < stored.length; i++) {
		// Normalizing is ~0.1 ms a page: let searches and page requests in between chunks.
		if (i % 100 === 99) {
			await new Promise((r) => setTimeout(r, 0));
			if (!live(c)) return;
		}
		const r = stored[i];
		if (r.page < m.pageCount) {
			c.doc.set(r.page, r.text);
			if (isTextless(r.text)) c.textless++;
		}
	}
	if (!live(c)) return;
	c.loading = false;
	// Outward from the reading position: start, start+1, start-1, start+2, ...
	for (let d = 0; d < m.pageCount * 2; d++) {
		const p = m.start + (d % 2 ? (d + 1) >> 1 : -(d >> 1));
		if (p >= 0 && p < m.pageCount && !c.doc.has(p) && !c.todo.includes(p)) c.todo.push(p);
		if (c.todo.length + c.doc.known >= m.pageCount) break;
	}
	if (!background) progress(c);
	// A search that arrived while loading covered only part of the text.
	if (c.search) runSearch(c.search, c.todo.length > 0);
	if (c.todo.length) schedule();
	else {
		const rec = await getDoc(c.hash);
		// Not awaited: building the index yields between chunks, and requests (searches)
		// must not queue behind it.
		if (rec && !rec.textDone) void finish(c);
		else if (background) {
			progress(c);
			closeBackground();
		}
	}
}

function close() {
	if (cur?.unsaved.length) void putTexts(cur.unsaved);
	cur = null;
	engine?.close();
}

function closeBackground() {
	if (bg?.unsaved.length) void putTexts(bg.unsaved);
	bg = null;
	bgEngine?.close();
}

// One page per task, so page, search and library requests are answered in between.
let scheduled = false;
const channel = new MessageChannel();
channel.port1.onmessage = () => {
	scheduled = false;
	void step();
};
function schedule() {
	if (scheduled) return;
	scheduled = true;
	channel.port2.postMessage(0);
}

let lastFlush = 0;
async function step() {
	// The open document first; the background one only when it is finished.
	const c = cur?.todo.length ? cur : bg?.todo.length ? bg : null;
	if (!c) return;
	if (!(await ensureEngine(c))) {
		c.todo = [];
		if (c.background) {
			progress(c, true);
			closeBackground();
		}
		schedule();
		return;
	}
	if (!live(c)) return schedule();
	const page = c.todo.shift()!;
	const text = engineFor(c).text(page).text;
	c.doc.set(page, text);
	if (isTextless(text)) c.textless++;
	c.unsaved.push({ hash: c.hash, page, text });
	const now = performance.now();
	const last = c.todo.length === 0;
	if (last || c.unsaved.length >= 25 || now - lastFlush > 500) {
		lastFlush = now;
		const batch = c.unsaved;
		c.unsaved = [];
		await putTexts(batch);
		// A background document reports once, when it is finished.
		if (!c.background) progress(c);
		if (c.search) runSearch(c.search, !last);
	}
	if (last) await finish(c);
	schedule();
}

const finishing = new Map<string, Promise<void>>();

/**
 * Every page is known: build the library index and record the result. Runs to the end
 * even if the document is closed meanwhile (its text is complete in memory), and only
 * once at a time per document.
 */
async function finish(c: Current): Promise<void> {
	let p = finishing.get(c.hash);
	if (!p) {
		p = buildIndex(c).finally(() => finishing.delete(c.hash));
		finishing.set(c.hash, p);
	}
	await p;
	// Every caller reports and cleans up its own state, even when it shared the build.
	if (live(c)) progress(c);
	if (c.background && bg === c) closeBackground();
}

async function buildIndex(c: Current) {
	const terms = new Map<string, Set<number>>();
	for (let p = 0; p < c.doc.pageCount; p++) {
		// Let searches and page requests in between chunks.
		if (p % 25 === 24) await new Promise((r) => setTimeout(r, 0));
		const t = c.doc.pageText(p);
		if (!t) continue;
		for (const w of tokenize(t.lower)) {
			let s = terms.get(w);
			if (!s) terms.set(w, (s = new Set()));
			s.add(p);
		}
	}
	const records: IndexRecord[] = [];
	for (const [term, pages] of terms) records.push({ hash: c.hash, term, pages: Uint32Array.from([...pages].sort((a, b) => a - b)) });
	// In batches, yielding between them: one transaction of ~20,000 puts would hold the
	// worker for tens of milliseconds. textDone is set last, so an interrupted build
	// simply runs again next time. Nothing is cleared first: records are keyed by
	// (hash, term) and a document's text never changes (the hash is its content), so a
	// rebuild only overwrites, and a search meanwhile never sees a partial index.
	for (let i = 0; i < records.length; i += 2000) {
		await putIndexRecords(records.slice(i, i + 2000));
		await new Promise((r) => setTimeout(r, 0));
	}
	await updateDoc(c.hash, { textDone: true, textless: c.textless });
}

function sendHits(id: number, hits: Hit[], complete: boolean) {
	const packed = packHits(hits);
	post({ t: 'hits', id, packed, complete }, [packed.buffer]);
}

function runSearch(m: Extract<ToText, { t: 'search' }>, partial: boolean) {
	const c = cur;
	if (!c) return;
	try {
		const opts = { regex: m.regex, from: m.from, to: m.to };
		if (m.near !== undefined) {
			// The nearest match first, so it shows while the rest are collected.
			const from = Math.max(m.near, m.from ?? 0);
			const first = c.doc.search(m.query, { ...opts, from, limit: 1 });
			const nearest = first.length ? first : c.doc.search(m.query, { ...opts, limit: 1 });
			if (nearest.length) sendHits(m.id, nearest, false);
		}
		const hits = c.doc.search(m.query, opts);
		const complete = !partial && c.todo.length === 0 && !c.loading;
		sendHits(m.id, hits, complete);
		c.search = complete ? null : { ...m, near: undefined };
	} catch (e) {
		c.search = null;
		post({ t: 'error', id: m.id, message: e instanceof SearchError ? e.message : String(e) });
	}
}

async function library(id: number, query: string) {
	const t0 = performance.now();
	const lower = normalize(query).lower;
	const terms = tokenize(lower);
	const docs: LibraryHit[] = [];
	if (terms.length) {
		// The last word is a prefix while it is being typed (3+ letters).
		const typing = !/\s$/.test(query);
		const perTerm = await Promise.all(
			terms.map((term, i) => lookupTerm(term, typing && i === terms.length - 1 && term.length >= 3)),
		);
		let acc: Map<string, Set<number>> | null = null;
		for (const recs of perTerm) {
			const m = new Map<string, Set<number>>();
			for (const r of recs) {
				let s = m.get(r.hash);
				if (!s) m.set(r.hash, (s = new Set()));
				for (const p of r.pages) s.add(p);
			}
			if (!acc) acc = m;
			else {
				for (const [hash, pages] of acc) {
					const other = m.get(hash);
					if (!other) acc.delete(hash);
					else acc.set(hash, new Set([...pages].filter((p) => other.has(p))));
				}
			}
		}
		const recency = new Map((await listDocs()).map((d, i) => [d.hash, i]));
		for (const [hash, pages] of acc ?? []) {
			if (!pages.size || !recency.has(hash)) continue;
			const sorted = [...pages].sort((a, b) => a - b);
			docs.push({ hash, pages: sorted.slice(0, 50), count: sorted.length });
		}
		docs.sort((a, b) => b.count - a.count || recency.get(a.hash)! - recency.get(b.hash)!);
	}
	const notes: LibraryNoteHit[] = [];
	const needle = lower.trim();
	if (needle) {
		const has = (s: string) => normalize(s).lower.includes(needle);
		for (const h of await listHighlights()) {
			if (h.id != null && has(h.text)) notes.push({ kind: 'highlight', hash: h.hash, id: h.id, page: h.spans[0]?.page ?? 0, text: h.text });
		}
		for (const b of await listBookmarks()) {
			if (b.id != null && has(b.text)) notes.push({ kind: 'bookmark', hash: b.hash, id: b.id, page: b.position.page, text: b.text });
		}
	}
	post({ t: 'library', id, docs: docs.slice(0, 200), notes: notes.slice(0, 200), ms: performance.now() - t0 });
}

async function handle(m: ToText) {
	switch (m.t) {
		case 'open':
		case 'background':
			// Not awaited: loading stored text takes a while for a big book, and searches and
			// page requests must not wait behind it (they see the new document at once).
			void open(m).catch((e) => console.error('text open failed', e));
			return;
		case 'close':
			return close();
		case 'page': {
			const c = cur;
			if (!c || !(await ensureEngine(c))) return post({ t: 'error', id: m.id, message: 'no document' });
			const { text, boxes } = engine!.text(m.page);
			const links = engine!.links(m.page);
			return post({ t: 'page', id: m.id, page: m.page, text, boxes, links }, [boxes.buffer]);
		}
		case 'search': {
			const c = cur;
			if (!c) return post({ t: 'error', id: m.id, message: 'no document' });
			// Unextracted pages go first, so the search completes as soon as possible.
			return runSearch(m, c.todo.length > 0 || c.loading);
		}
		case 'find': {
			const c = cur;
			if (!c) return post({ t: 'error', id: m.id, message: 'no document' });
			const packed = m.patterns.map((p) => {
				try {
					return packHits(c.doc.search(p, { regex: true, limit: m.limit }));
				} catch {
					return new Int32Array(0);
				}
			});
			return post({ t: 'found', id: m.id, packed }, packed.map((p) => p.buffer));
		}
		case 'cancel':
			if (cur?.search?.id === m.id) cur.search = null;
			return;
		case 'library':
			return library(m.id, m.query);
		case 'forget':
			if (cur?.hash === m.hash) close();
			if (bg?.hash === m.hash) closeBackground();
			return;
	}
}

// Requests are handled in order; extraction steps run between them.
const queue: ToText[] = [];
let busy = false;
async function pump() {
	if (busy) return;
	busy = true;
	try {
		while (queue.length) {
			const m = queue.shift()!;
			try {
				await handle(m);
			} catch (e) {
				if ('id' in m) post({ t: 'error', id: m.id, message: String(e) });
			}
		}
	} finally {
		busy = false;
	}
}

self.onmessage = (ev: MessageEvent<ToText>) => {
	const m = ev.data;
	if (m.t === 'init') {
		void loadMupdf(m.wasmUrl, m.module).then(({ mu }) => {
			engine = new MupdfEngine(mu);
			bgEngine = new MupdfEngine(mu);
			post({ t: 'ready' });
			markReady();
		});
		return;
	}
	queue.push(m);
	void pump();
};
