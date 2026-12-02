// Macros: your own commands in JavaScript (macros.js), each bindable like a built-in
// command as macro_<name>. They run in a worker made from a blob: URL, so the page's
// security policy applies inside it; network and storage functions are also removed
// from its scope (a second layer only: code can sometimes get them back). A macro talks
// to the app only through the small API below, by messages.

export interface MacroInfo {
	/** The command name, macro_<name>. */
	command: string;
	desc: string;
}

/** What a macro sees of the app when it runs. */
export interface MacroContext {
	doc: { title: string; fileName: string; hash: string; pageCount: number } | null;
	/** Zero-based. */
	page: number;
	selection: string;
	zoom: number;
	marks: { letter: string; page: number }[];
}

/** The app's side of a macro's calls. */
export type MacroCall = (method: string, args: unknown[]) => Promise<unknown>;

export class MacroError extends Error {
	constructor(
		message: string,
		/** Line in macros.js, when known. */
		readonly line?: number,
	) {
		super(message);
	}
}

const PRELUDE = `"use strict";
(() => {
	const remove = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'importScripts', 'indexedDB', 'caches', 'BroadcastChannel', 'Worker', 'SharedWorker', 'RTCPeerConnection', 'navigator'];
	for (const k of remove) { try { Object.defineProperty(self, k, { value: undefined, writable: false, configurable: false }); } catch (e) { /* not removable */ } }
})();
const __macros = new Map();
function macro(name, desc, fn) {
	// A mistake is reported at the line of the macro() call (from the stack), not here.
	const bad = (message) => {
		let line = 0, n = 0;
		for (const l of String(new Error().stack || '').split('\\n')) { const m = /:(\\d+):\\d+\\)?\\s*$/.exec(l); if (m && ++n === 3) { line = Number(m[1]); break; } }
		self.postMessage({ t: 'bad', line, message });
		throw new Error(message);
	};
	if (typeof desc === 'function') { fn = desc; desc = ''; }
	if (typeof name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(name)) bad('macro name ' + JSON.stringify(name) + ': use lowercase letters, digits and _');
	if (typeof fn !== 'function') bad('macro ' + name + ': the last argument must be a function');
	if (__macros.has(name)) bad('macro ' + name + ' is defined twice');
	__macros.set(name, { desc: String(desc || ''), fn });
}
`;

const EPILOGUE = `
;(() => {
	const post = self.postMessage.bind(self);
	let next = 1;
	const calls = new Map();
	const call = (method, ...args) => new Promise((ok, fail) => { const id = next++; calls.set(id, [ok, fail]); post({ t: 'call', id, method, args }); });
	self.onmessage = async (e) => {
		const m = e.data;
		if (m.t === 'result') {
			const c = calls.get(m.id);
			calls.delete(m.id);
			if (c) m.error ? c[1](new Error(m.error)) : c[0](m.value);
			return;
		}
		if (m.t !== 'run') return;
		try {
			const mac = __macros.get(m.name);
			if (!mac) throw new Error('no macro named ' + m.name);
			const vp = Object.freeze({
				...m.ctx,
				goto: (page) => call('goto', page),
				run: (command, count) => call('run', command, count),
				copy: (text) => call('copy', text),
				openUrl: (url) => call('openUrl', url),
				flash: (message) => call('flash', message),
				pageText: (page) => call('pageText', page),
			});
			await mac.fn(vp);
			post({ t: 'done', id: m.id });
		} catch (err) {
			post({ t: 'done', id: m.id, error: (err && err.message) || String(err) });
		}
	};
	post({ t: 'defined', macros: [...__macros].map(([name, v]) => ({ name, desc: v.desc })) });
})();
`;

const PRELUDE_LINES = PRELUDE.split('\n').length - 1;

/** The worker's whole script: the sandbox around the user's macros.js. */
export function sandboxSource(source: string): string {
	return PRELUDE + source + EPILOGUE;
}
const LOAD_TIMEOUT = 3000;
const RUN_TIMEOUT = 10000;

type FromMacro =
	| { t: 'defined'; macros: { name: string; desc: string }[] }
	| { t: 'bad'; line: number; message: string }
	| { t: 'call'; id: number; method: string; args: unknown[] }
	| { t: 'done'; id: number; error?: string };

/** One macros.js, loaded in its own worker. */
export class MacroHost {
	private worker: Worker | null = null;
	private url = '';
	private runs = new Map<number, { resolve: () => void; reject: (e: Error) => void; timer: number }>();
	private nextRun = 1;
	list: MacroInfo[] = [];

	constructor(
		private source: string,
		private onCall: MacroCall,
	) {}

	/** Start the worker and read the macro definitions. Rejects with the error and its line. */
	load(): Promise<MacroInfo[]> {
		this.terminate();
		this.url = URL.createObjectURL(new Blob([sandboxSource(this.source)], { type: 'text/javascript' }));
		const w = new Worker(this.url, { name: 'macros' });
		this.worker = w;
		return new Promise((resolve, reject) => {
			const timer = window.setTimeout(() => {
				this.terminate();
				reject(new MacroError('macros.js took too long to load (an endless loop at the top level?)'));
			}, LOAD_TIMEOUT);
			const userLines = this.source.split('\n').length;
			const lineOf = (n: number) => (n > PRELUDE_LINES ? Math.min(userLines, n - PRELUDE_LINES) : undefined);
			w.onerror = (e) => {
				e.preventDefault();
				clearTimeout(timer);
				// Firefox reports a syntax error in a worker script without a message or line.
				const err = new MacroError(
					(e.message || 'a syntax error (this browser gives no details)').replace(/^Uncaught /, ''),
					lineOf(e.lineno),
				);
				// After loading, an error ends any macro that is running.
				for (const r of this.runs.values()) r.reject(err);
				this.runs.clear();
				if (!this.list.length) {
					this.terminate();
					reject(err);
				}
			};
			w.onmessage = (ev: MessageEvent<FromMacro>) => {
				const m = ev.data;
				if (m.t === 'bad') {
					// A mistake in a macro() call while loading.
					clearTimeout(timer);
					this.terminate();
					reject(new MacroError(m.message, lineOf(m.line)));
				} else if (m.t === 'defined') {
					clearTimeout(timer);
					this.list = m.macros.map((x) => ({ command: `macro_${x.name}`, desc: x.desc }));
					resolve(this.list);
				} else if (m.t === 'call') {
					void this.onCall(m.method, Array.isArray(m.args) ? m.args : []).then(
						(value) => w.postMessage({ t: 'result', id: m.id, value: value ?? null }),
						(e: unknown) => w.postMessage({ t: 'result', id: m.id, error: e instanceof Error ? e.message : String(e) }),
					);
				} else if (m.t === 'done') {
					const r = this.runs.get(m.id);
					if (!r) return;
					this.runs.delete(m.id);
					clearTimeout(r.timer);
					if (m.error) r.reject(new MacroError(m.error));
					else r.resolve();
				}
			};
		});
	}

	/** Run a macro by its command name (macro_<name>). */
	run(command: string, ctx: MacroContext): Promise<void> {
		const w = this.worker;
		if (!w) return Promise.reject(new MacroError('macros are not loaded'));
		const id = this.nextRun++;
		return new Promise((resolve, reject) => {
			const timer = window.setTimeout(() => {
				this.runs.delete(id);
				// A macro that doesn't finish is stopped, with every other one: reload them.
				const source = this.source;
				this.terminate();
				this.source = source;
				void this.load().catch(() => {});
				reject(new MacroError(`${command} took longer than ${RUN_TIMEOUT / 1000} s and was stopped`));
			}, RUN_TIMEOUT);
			this.runs.set(id, { resolve, reject, timer });
			w.postMessage({ t: 'run', id, name: command.slice('macro_'.length), ctx });
		});
	}

	terminate() {
		this.worker?.terminate();
		this.worker = null;
		if (this.url) URL.revokeObjectURL(this.url);
		this.url = '';
		for (const r of this.runs.values()) {
			clearTimeout(r.timer);
			r.reject(new MacroError('macros were reloaded'));
		}
		this.runs.clear();
	}
}

export const MACROS_TEMPLATE = `// macros.js: your own commands, in JavaScript.
// Each macro(name, description, fn) adds a command macro_<name>. Bind it in
// keys_user.config like any other command, for example:
//   macro_copy_citation     <leader>c
// or run it from the command palette (:) or with "execute".
//
// fn receives vp, with:
//   vp.doc         { title, fileName, hash, pageCount }, or null with no document open
//   vp.page        the current page (0 is the first)
//   vp.selection   the selected text ('' when nothing is selected)
//   vp.zoom, vp.marks
// and these functions, each returning a promise:
//   vp.goto(page), vp.run(command, count), vp.copy(text), vp.flash(message),
//   vp.openUrl(url)   (web and mail links, only when the macro was started by a key)
//   vp.pageText(page)
//
// Macros run in a sandboxed worker: no network, no storage, 10 seconds at most.

macro('copy_citation', 'Copy “Title, page N” to the clipboard', async (vp) => {
	if (!vp.doc) return vp.flash('No document open');
	await vp.copy(\`\${vp.doc.title}, page \${vp.page + 1}\`);
	await vp.flash('Citation copied');
});
`;
