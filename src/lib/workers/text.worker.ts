/// <reference lib="webworker" />
// Text worker: extracts every page's text once (from the current page outward, at low
// priority), stores it in IndexedDB, builds the document's library-index records, and
// answers searches. Character boxes aren't stored; they are extracted again on request
// (a few milliseconds a page) for selection and match highlighting.
import { loadMupdf, MupdfEngine } from '../engine/mupdf-adapter';
import { STREAM_THRESHOLD } from '../engine/types';
import { DocText, SearchError } from '../text/doctext';
import { normalize, tokenize } from '../text/normalize';
import { readDocSource } from '../storage/opfs';
import {
	getDoc,
	getTexts,
	listBookmarks,
	listDocs,
	listHighlights,
	lookupTerm,
	putIndex,
	putTexts,
	updateDoc,
	type IndexRecord,
	type TextRecord,
} from '../storage/db';
import type { FromText, LibraryHit, LibraryNoteHit, ToText } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

let ready: Promise<void> | null = null;
let engine: MupdfEngine | null = null;

interface Current {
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
}
let cur: Current | null = null;

function post(m: FromText, transfer: Transferable[] = []) {
	self.postMessage(m, transfer);
}

function ensureEngine(c: Current): Promise<boolean> {
	// One open per document, shared by extraction steps and page requests.
	c.opening ??= (async () => {
		await ready;
		const src = await readDocSource(c.hash, STREAM_THRESHOLD);
		if (!src || cur !== c) return false;
		return engine!.open(src, c.password).ok;
	})();
	return c.opening;
}

function isTextless(text: string) {
	return text.replace(/\s/g, '').length < 20;
}

function progress(c: Current) {
	post({ t: 'progress', hash: c.hash, known: c.doc.known, total: c.doc.pageCount, done: c.todo.length === 0, textless: c.textless });
}

async function open(m: Extract<ToText, { t: 'open' }>) {
	close();
	const c: Current = {
		hash: m.hash,
		password: m.password,
		doc: new DocText(m.pageCount),
		todo: [],
		textless: 0,
		opening: null,
		unsaved: [],
		search: null,
	};
	cur = c;
	for (const r of await getTexts(m.hash)) {
		if (r.page < m.pageCount) {
			c.doc.set(r.page, r.text);
			if (isTextless(r.text)) c.textless++;
		}
	}
	if (cur !== c) return;
	// Outward from the reading position: start, start+1, start-1, start+2, ...
	for (let d = 0; d < m.pageCount * 2; d++) {
		const p = m.start + (d % 2 ? (d + 1) >> 1 : -(d >> 1));
		if (p >= 0 && p < m.pageCount && !c.doc.has(p) && !c.todo.includes(p)) c.todo.push(p);
		if (c.todo.length + c.doc.known >= m.pageCount) break;
	}
	progress(c);
	if (c.todo.length) schedule();
	else {
		const rec = await getDoc(c.hash);
		if (rec && !rec.textDone) await finish(c);
	}
}

function close() {
	if (cur?.unsaved.length) void putTexts(cur.unsaved);
	cur = null;
	engine?.close();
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
	const c = cur;
	if (!c || !c.todo.length) return;
	if (!(await ensureEngine(c))) {
		c.todo = [];
		return;
	}
	if (cur !== c) return;
	const page = c.todo.shift()!;
	const text = engine!.text(page).text;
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
		progress(c);
		if (c.search) runSearch(c.search, !last);
	}
	if (last) await finish(c);
	else schedule();
}

/** Every page is known: build the library index and record the result. */
async function finish(c: Current) {
	const terms = new Map<string, Set<number>>();
	for (let p = 0; p < c.doc.pageCount; p++) {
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
	await putIndex(c.hash, records);
	await updateDoc(c.hash, { textDone: true, textless: c.textless });
	if (cur === c) progress(c);
}

function runSearch(m: Extract<ToText, { t: 'search' }>, partial: boolean) {
	const c = cur;
	if (!c) return;
	try {
		const hits = c.doc.search(m.query, { regex: m.regex, from: m.from, to: m.to });
		const complete = !partial && c.todo.length === 0;
		post({ t: 'hits', id: m.id, hits, complete });
		c.search = complete ? null : m;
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
			return open(m);
		case 'close':
			return close();
		case 'page': {
			const c = cur;
			if (!c || !(await ensureEngine(c))) return post({ t: 'error', id: m.id, message: 'no document' });
			const { text, boxes } = engine!.text(m.page);
			return post({ t: 'page', id: m.id, page: m.page, text, boxes }, [boxes.buffer]);
		}
		case 'search': {
			const c = cur;
			if (!c) return post({ t: 'error', id: m.id, message: 'no document' });
			// Unextracted pages go first, so the search completes as soon as possible.
			return runSearch(m, c.todo.length > 0);
		}
		case 'cancel':
			if (cur?.search?.id === m.id) cur.search = null;
			return;
		case 'library':
			return library(m.id, m.query);
		case 'forget':
			if (cur?.hash === m.hash) close();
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
		ready = loadMupdf(m.wasmUrl).then((mu) => {
			engine = new MupdfEngine(mu);
			post({ t: 'ready' });
		});
		return;
	}
	queue.push(m);
	void pump();
};
