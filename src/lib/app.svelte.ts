// The app controller. Small view state is reactive ($state); large data (documents,
// outline, picker items) is held in $state.raw so Svelte doesn't deep-proxy it.
// The viewer and the key engine are plain TypeScript and live outside Svelte.

import sioyekKeys from '../../third_party/sioyek/keys.config?raw';
import overrideKeys from './keys/overrides.config?raw';
import gridKeys from './keys/grid.config?raw';
import { COMMANDS, laterLabel } from './commands/registry';
import type { OutlineEntry } from './engine/types';
import { fuzzyFilter } from './fuzzy';
import { titleLookup } from './util';
import { normalize, tokenize } from './text/normalize';
import {
	DEFAULT_PREFS,
	defaultPrefsText,
	mergeKeyLayers,
	parseKeysConfig,
	parsePrefsConfig,
	type Binding,
	type ConfigIssue,
	type Prefs,
} from './keys/config';
import { KeyEngine, leaderToken, type Invocation, type PendingState } from './keys/engine';
import { formatKeys } from './keys/keyspec';
import {
	deleteDocData,
	getConfig,
	getDoc,
	getMark,
	listBookmarks,
	listDocs,
	listHighlights,
	listMarks,
	pushHistory,
	putConfig,
	putDoc,
	setMark,
	updateDoc,
	type DocRecord,
	type HighlightRecord,
	type MarkRecord,
} from './storage/db';
import { deleteDoc, storageEstimate } from './storage/opfs';
import type { Position } from './viewer/layout';
import { DEFAULT_VIEWER_PREFS, Viewer } from './viewer/viewer';
import { RenderPool } from './workers/pool';
import { TextClient, type TextProgress } from './workers/text-client';
import { PageTextCache } from './text/page-cache';
import { Search, type SearchKind } from './features/search.svelte';
import { Selection } from './features/selection.svelte';
import { Annotations } from './features/annotations.svelte';
import type { PageMark } from './viewer/viewer';
import type { FromHash, ToHash } from './workers/protocol';
import { spawnWorker } from './workers/spawn';
import hashWorkerUrl from './workers/hash.worker.ts?worker&url';

export interface PickItem {
	id: string;
	label: string;
	detail?: string;
	hint?: string;
	indent?: number;
}

export type Panel =
	| { kind: 'none' }
	| {
			kind: 'picker';
			title: string;
			placeholder: string;
			items: PickItem[];
			/** Optional extra items computed from the query (e.g. "go to page 42"). */
			extra?: (q: string) => PickItem[];
			onPick: (item: PickItem) => void;
			selected?: number;
			/** Called as the query changes (results computed elsewhere, e.g. library search). */
			onQuery?: (q: string) => void;
			/** Items are already the results: don't filter them again. */
			remote?: boolean;
			/** A line under the list. */
			note?: string;
	  }
	| {
			kind: 'prompt';
			title: string;
			placeholder: string;
			input: 'text' | 'number' | 'password';
			initial?: string;
			onSubmit: (value: string) => void;
	  }
	| { kind: 'config'; name: string; text: string; readonly: boolean; issues: ConfigIssue[] }
	| { kind: 'search'; search: SearchKind }
	| { kind: 'confirm'; text: string; onYes: () => void };

export const KEYS_USER = 'keys_user.config';
export const PREFS_USER = 'prefs_user.config';

const HISTORY_MEMORY = 200;

interface JumpState {
	hash: string;
	position: Position;
}

const POS_KEY = 'vim-pdf-pos:';

/** A document's last position; zoom is null when a fit mode (width, height) was active. */
interface SavedPosition {
	position: Position;
	zoom: number | null;
}

const toPatch = (s: SavedPosition) => ({ position: s.position, zoom: s.zoom ?? undefined });

export class AppController {
	// ---- small reactive view state
	page = $state(0);
	pageCount = $state(0);
	zoom = $state(1);
	title = $state('');
	hash = $state('');
	panel: Panel = $state.raw({ kind: 'none' });
	pending: PendingState | null = $state.raw(null);
	showWhichKey = $state(false);
	message = $state('');
	dark = $state(false);
	custom = $state(false);
	presentation = $state(false);
	statusbar = $state(true);
	scrollbar = $state(true);
	loading = $state(false);
	dropping = $state(false);
	prefs: Prefs = $state.raw({ ...DEFAULT_PREFS });
	docs: DocRecord[] = $state.raw([]);
	marks: MarkRecord[] = $state.raw([]);
	outline: OutlineEntry[] = $state.raw([]);
	bindings: Binding[] = $state.raw([]);
	updateReady: (() => void) | null = $state.raw(null);
	storage: { usage: number; quota: number } | null = $state.raw(null);
	lastJumpMs = $state(0);
	grid = $state(false);
	/** Mouse selections become highlights at once (toggle_select_highlight). */
	selectHighlight = $state(false);
	textProgress: TextProgress | null = $state.raw(null);

	// ---- non-reactive internals
	viewer: Viewer | null = null;
	pool: RenderPool | null = null;
	text: TextClient | null = null;
	/** Character boxes of recently used pages (selection, highlights, matches). */
	readonly chars = new PageTextCache(() => {
		// A page's text is wanted (a selection, a match): start text work now if it was
		// waiting for the first sharp page.
		this.textGo?.();
		return this.text;
	});
	readonly search = new Search(this);
	readonly selection = new Selection(this);
	readonly notes = new Annotations(this);
	engine: KeyEngine;
	private hashWorker: Worker | null = null;
	// Plain Map on purpose: pending worker replies are not view state.
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	private hashCalls = new Map<number, (m: FromHash) => void>();
	private nextHashId = 1;
	private msgTimer = 0;
	private whichKeyTimer = 0;
	private saveTimer = 0;
	private lastSave = 0;
	private jumps: JumpState[] = [];
	private jumpIdx = 0;
	private fileInput: HTMLInputElement | null = null;
	private mouse = { x: -1, y: -1 };
	private indexTimer = 0;
	/** Documents that couldn't be indexed this session (missing, wrong password). */
	private indexSkip: string[] = [];

	constructor() {
		this.engine = new KeyEngine([], { leader: 'space', sequenceTimeout: 1000, holdPrefixes: true });
		this.engine.onInvoke = (inv) => this.invoke(inv);
		this.engine.onPending = (p) => this.setPending(p);
		this.engine.onEscape = () => {
			this.closePanel();
			this.search.hide();
			if (this.selection.active) this.selection.clear();
			this.notes.select(null);
		};
		this.search.chapterRange = () => this.chapterRange();
	}

	// ================================================================ setup

	/** Mount the viewer into its host element (called once by ViewerHost). */
	mountViewer(host: HTMLElement) {
		this.pool = new RenderPool();
		this.viewer = new Viewer(host, this.pool, {
			...DEFAULT_VIEWER_PREFS,
			gap: this.prefs.page_separator_width,
			cacheBytes: this.prefs.bitmap_cache_mb * 1024 * 1024,
			tileOnZoomOut: this.prefs.tile_on_zoom_out,
			gridColumns: this.prefs.grid_columns,
		});
		this.viewer.onChange = (s) => {
			this.page = s.page;
			this.pageCount = s.pageCount;
			this.zoom = s.zoom;
			if (this.grid !== s.grid) {
				this.grid = s.grid;
				this.engine.mode = s.grid ? 'grid' : 'normal';
				// Match counts appear on grid cells only.
				this.viewer?.refreshMarks();
			}
			this.queueSave();
		};
		this.viewer.marksFor = (p) => this.marksFor(p);
		this.viewer.badgeFor = (p) => {
			if (!this.viewer?.grid) return '';
			const n = this.search.countOn(p);
			return n ? String(n) : '';
		};
		this.text = new TextClient();
		this.text.onProgress = (p) => {
			if (p.background) {
				if (p.failed) this.indexSkip.push(p.hash);
				this.queueBackgroundIndex(300);
				return;
			}
			if (p.hash !== this.hash) return;
			this.textProgress = p;
			if (p.done) this.queueBackgroundIndex(1000);
		};
		this.chars.onLoad = (p) => this.viewer?.refreshMarks([p]);
		const sc = this.viewer.scroller;
		sc.addEventListener('click', (e) => {
			const v = this.viewer;
			const pt = v?.pointAt(e.clientX, e.clientY);
			if (!v || !pt) return;
			if (v.grid) {
				// Click outlines a page; a second click on it opens it in one column.
				if (v.focus === pt.page && e.detail >= 2) v.setGrid(false);
				else v.setFocus(pt.page);
				return;
			}
			// A plain click on a highlight selects it (for delete_highlight and retyping).
			if (!this.selection.active) this.notes.select(this.notes.highlightAt(pt));
		});
		sc.addEventListener('mousedown', (e) => void this.selection.down(e));
		window.addEventListener('mousemove', (e) => void this.selection.move(e));
		window.addEventListener('mouseup', () => this.selection.up());
		// The browser's own copy (Ctrl-C with no binding, the menu) copies the selection too.
		document.addEventListener('copy', (e) => {
			if (this.panel.kind !== 'none' || !this.selection.text) return;
			e.clipboardData?.setData('text/plain', this.selection.text);
			e.preventDefault();
		});
		host.addEventListener('mousemove', (e) => {
			const r = this.viewer!.scroller.getBoundingClientRect();
			this.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
		});
		return () => {
			this.viewer?.destroy();
			this.pool?.terminate();
			this.text?.terminate();
			this.viewer = null;
			this.pool = null;
			this.text = null;
		};
	}

	setFileInput(el: HTMLInputElement) {
		this.fileInput = el;
	}

	async init() {
		await this.loadConfig();
		performance.mark('vimpdf:interactive');
		this.dark = this.prefs.default_dark_mode;
		this.selectHighlight = this.prefs.select_highlight;
		this.statusbar = this.prefs.should_show_status_bar;
		await this.applyPendingPositions();
		this.docs = await listDocs();
		if (this.docs.length) this.requestPersistence();
		if (this.docs.length) localStorage.setItem('vim-pdf-used', '1');
		this.consumeLaunchQueue();
		// A file opened from the OS reaches the consumer in a later task.
		await new Promise((r) => setTimeout(r, 0));
		if (!this.launched && this.docs[0]) await this.openHash(this.docs[0].hash);
		if (!this.docs.length && localStorage.getItem('vim-pdf-used'))
			this.flash('The library is empty but this app was used before: browser storage may have been cleared.', 10000);
	}

	private launched = false;

	/**
	 * Ask the browser not to evict our storage under pressure. Never awaited: Firefox
	 * answers with a permission prompt, and startup must not wait for the user.
	 */
	private requestPersistence() {
		const st = navigator.storage;
		if (!st?.persist) return;
		void st
			.persisted()
			.then((p) => (p ? true : st.persist()))
			.catch(() => false);
	}

	/** Files opened from the OS (default PDF handler / Open with) arrive here, never in the URL. */
	private consumeLaunchQueue() {
		const lq = (window as unknown as { launchQueue?: { setConsumer(cb: (p: { files: FileSystemFileHandle[] }) => void): void } })
			.launchQueue;
		lq?.setConsumer(async (params) => {
			const f = params.files?.[0];
			if (!f) return;
			this.launched = true;
			await this.openFile(await f.getFile());
		});
	}

	async loadConfig() {
		const keysText = (await getConfig(KEYS_USER)) ?? '';
		const prefsText = (await getConfig(PREFS_USER)) ?? '';
		this.prefs = { ...DEFAULT_PREFS, ...parsePrefsConfig(prefsText).prefs };
		this.bindings = mergeKeyLayers([parseKeysConfig(sioyekKeys), parseKeysConfig(overrideKeys), parseKeysConfig(keysText)]);
		this.engine.opts = {
			leader: leaderToken(this.prefs.leader),
			sequenceTimeout: this.prefs.sequence_timeout,
			holdPrefixes: this.prefs.which_key_enabled,
		};
		const grid = mergeKeyLayers([{ bindings: this.bindings, unbinds: [], issues: [] }, parseKeysConfig(gridKeys)]);
		this.engine.setBindings(this.bindings, { grid });
		if (this.viewer)
			this.viewer.prefs = {
				...this.viewer.prefs,
				gap: this.prefs.page_separator_width,
				tileOnZoomOut: this.prefs.tile_on_zoom_out,
				gridColumns: Math.max(2, Math.round(this.prefs.grid_columns)),
			};
	}

	// ================================================================ keys

	/** Keypress-to-next-frame latencies (ms) of recent handled keys, for the benchmarks. */
	readonly keyLatency: number[] = [];

	onKey = (e: KeyboardEvent) => {
		if (this.panel.kind !== 'none') {
			// Panels own the keyboard; their inputs handle Escape themselves.
			return;
		}
		if (this.engine.handle(e)) {
			e.preventDefault();
			e.stopPropagation();
			this.pool?.touch();
			const t = e.timeStamp;
			requestAnimationFrame(() => {
				this.keyLatency.push(performance.now() - t);
				if (this.keyLatency.length > 500) this.keyLatency.shift();
			});
		}
	};

	private setPending(p: PendingState | null) {
		this.pending = p;
		clearTimeout(this.whichKeyTimer);
		if (!p) {
			this.showWhichKey = false;
			return;
		}
		if (!this.prefs.which_key_enabled) return;
		if (this.showWhichKey || this.prefs.which_key_delay <= 0) {
			this.showWhichKey = true;
			return;
		}
		this.whichKeyTimer = window.setTimeout(() => (this.showWhichKey = true), this.prefs.which_key_delay);
	}

	/** Keys bound to a command, for the palette. */
	keysFor(command: string): string {
		return this.bindings
			.filter((b) => b.commands.length === 1 && b.commands[0] === command)
			.slice(0, 2)
			.map((b) => formatKeys(b.keys))
			.join(', ');
	}

	/** Recent documents other than the open one: Leader 1–9 and Leader Leader. */
	get recent(): DocRecord[] {
		return this.docs.filter((d) => d.hash !== this.hash);
	}

	// ================================================================ commands

	private invoke(inv: Invocation) {
		const t0 = performance.now();
		for (const c of inv.commands) this.run(c, inv.count, inv.symbol);
		this.lastJumpMs = performance.now() - t0;
	}

	run(name: string, count: number | null = null, symbol?: string) {
		const v = this.viewer;
		const n = count ?? 1;
		const def = COMMANDS[name];
		if (!def) return this.flash(`Unknown command: ${name}`);
		const later = laterLabel(def);
		if (later) return this.flash(`${name}: ${later}`);
		const needsDoc = !['command', 'open_document', 'open_prev_doc', 'open_last_document', 'keys_user', 'prefs_user', 'keys', 'prefs', 'toggle_dark_mode', 'toggle_custom_color', 'toggle_statusbar', 'toggle_scrollbar', 'toggle_fullscreen', 'library_search', 'goto_highlight_g', 'goto_bookmark_g'].includes(name) && !name.startsWith('open_recent_');
		if (needsDoc && (!v || !this.hash)) return this.flash('No document open. Press Space o to open a file.');
		const lineDy = 36 * this.prefs.vertical_move_amount * (v?.zoom ?? 1);
		const lineDx = 36 * this.prefs.horizontal_move_amount * (v?.zoom ?? 1);
		switch (name) {
			case 'goto_beginning':
				this.jump(() => (count ? v!.gotoPage(count - 1) : v!.gotoPage(0)));
				break;
			case 'goto_end':
				this.jump(() => (count ? v!.gotoPage(count - 1) : v!.gotoPage(v!.pageCount - 1, 'bottom')));
				break;
			case 'goto_page_with_page_number':
				if (count) this.jump(() => v!.gotoPage(count - 1));
				else this.promptPage();
				break;
			case 'next_page':
				if (this.presentation) v!.gotoPage(v!.currentPage + n);
				else v!.nextPage(n);
				break;
			case 'previous_page':
				if (this.presentation) v!.gotoPage(v!.currentPage - n);
				else v!.nextPage(-n);
				break;
			case 'screen_down':
				if (this.presentation) v!.gotoPage(v!.currentPage + n);
				else v!.screen(n, this.prefs.move_screen_ratio);
				break;
			case 'screen_up':
				if (this.presentation) v!.gotoPage(v!.currentPage - n);
				else v!.screen(-n, this.prefs.move_screen_ratio);
				break;
			case 'move_down':
			case 'move_visual_mark_down':
				if (this.presentation) v!.gotoPage(v!.currentPage + n);
				else v!.scrollBy(lineDy * n);
				break;
			case 'move_up':
			case 'move_visual_mark_up':
				if (this.presentation) v!.gotoPage(v!.currentPage - n);
				else v!.scrollBy(-lineDy * n);
				break;
			// Sioyek's move_left/right move the document, so the view goes the other way.
			case 'move_left':
				v!.scrollBy(0, lineDx * n);
				break;
			case 'move_right':
				v!.scrollBy(0, -lineDx * n);
				break;
			case 'goto_top_of_page':
				v!.pageTop();
				break;
			case 'goto_bottom_of_page':
				v!.pageBottom();
				break;
			case 'goto_left':
				v!.horizontal('left', false);
				break;
			case 'goto_right':
				v!.horizontal('right', false);
				break;
			case 'goto_left_smart':
				v!.horizontal('left', true);
				break;
			case 'goto_right_smart':
				v!.horizontal('right', true);
				break;

			case 'prev_state':
				void this.historyStep(-n, false);
				break;
			case 'next_state':
				void this.historyStep(n, false);
				break;
			case 'pop_state':
				void this.historyStep(-1, true);
				break;

			case 'zoom_in':
				v!.zoomBy(this.prefs.zoom_inc_factor ** n);
				break;
			case 'zoom_out':
				v!.zoomBy(this.prefs.zoom_inc_factor ** -n);
				break;
			case 'zoom_in_cursor':
				v!.zoomBy(this.prefs.zoom_inc_factor ** n, this.mouse.x >= 0 ? this.mouse : undefined);
				break;
			case 'zoom_out_cursor':
				v!.zoomBy(this.prefs.zoom_inc_factor ** -n, this.mouse.x >= 0 ? this.mouse : undefined);
				break;
			case 'fit_to_page_width':
				v!.fitWidth(false);
				break;
			case 'fit_to_page_width_smart':
				v!.fitWidth(true);
				break;
			case 'fit_to_page_height':
				v!.fitHeight(false);
				break;
			case 'fit_to_page_height_smart':
				v!.fitHeight(true);
				break;
			case 'fit_to_page_width_ratio':
				v!.fitWidth(false);
				v!.setZoom(v!.zoom * 0.75);
				break;
			case 'rotate_clockwise':
				v!.rotate(90 * n);
				break;
			case 'rotate_counterclockwise':
				v!.rotate(-90 * n);
				break;

			case 'toggle_grid':
				v!.setGrid(!v!.grid);
				break;
			case 'grid_left':
				v!.moveFocus(-n);
				break;
			case 'grid_right':
				v!.moveFocus(n);
				break;
			case 'grid_down':
				v!.moveFocus(v!.cols * n);
				break;
			case 'grid_up':
				v!.moveFocus(-v!.cols * n);
				break;
			case 'grid_open':
				v!.setGrid(false);
				break;

			case 'search':
				this.openSearch('plain');
				break;
			case 'regex_search':
				this.openSearch('regex');
				break;
			case 'chapter_search':
				this.openSearch('chapter');
				break;
			case 'next_item':
				this.search.step(n);
				break;
			case 'library_search':
				void this.openLibrarySearch();
				break;
			case 'copy':
				void this.copyCmd();
				break;
			case 'add_highlight':
				if (symbol) this.addHighlightCmd(symbol.toLowerCase());
				break;
			case 'delete_highlight':
				this.deleteHighlightCmd();
				break;
			case 'goto_highlight':
				void this.listHighlightsPicker(false);
				break;
			case 'goto_highlight_g':
				void this.listHighlightsPicker(true);
				break;
			case 'goto_next_highlight':
				this.stepHighlight(1);
				break;
			case 'goto_prev_highlight':
				this.stepHighlight(-1);
				break;
			case 'goto_next_highlight_of_type':
				if (symbol) this.stepHighlight(1, symbol.toLowerCase());
				break;
			case 'goto_prev_highlight_of_type':
				if (symbol) this.stepHighlight(-1, symbol.toLowerCase());
				break;
			case 'toggle_select_highlight':
				this.selectHighlight = !this.selectHighlight;
				this.flash(
					this.selectHighlight
						? `Select to highlight: on (type ${this.prefs.select_highlight_type})`
						: 'Select to highlight: off',
				);
				break;
			case 'add_bookmark':
				this.promptBookmark();
				break;
			case 'delete_bookmark':
				this.deleteBookmarkCmd();
				break;
			case 'goto_bookmark':
				void this.listBookmarksPicker(false);
				break;
			case 'goto_bookmark_g':
				void this.listBookmarksPicker(true);
				break;
			case 'previous_item':
				this.search.step(-n);
				break;

			case 'goto_toc':
				this.openToc();
				break;
			case 'next_chapter':
				this.chapter(n);
				break;
			case 'prev_chapter':
				this.chapter(-n);
				break;

			case 'set_mark':
				if (symbol) void this.setMarkAt(symbol);
				break;
			case 'goto_mark':
				if (symbol) void this.gotoMark(symbol);
				break;

			case 'toggle_dark_mode':
				this.dark = !this.dark;
				if (this.dark) this.custom = false;
				break;
			case 'toggle_custom_color':
				this.custom = !this.custom;
				if (this.custom) this.dark = false;
				break;
			case 'toggle_presentation_mode':
				this.presentation = !this.presentation;
				if (this.presentation) {
					const p = v!.currentPage;
					v!.fitHeight(false);
					v!.gotoPage(p);
				} else v!.fitWidth(false);
				break;
			case 'toggle_statusbar':
				this.statusbar = !this.statusbar;
				break;
			case 'toggle_scrollbar':
				this.scrollbar = !this.scrollbar;
				break;
			case 'toggle_fullscreen':
				if (document.fullscreenElement) void document.exitFullscreen();
				else void document.documentElement.requestFullscreen().catch(() => {});
				break;

			case 'open_document':
				this.requestFile();
				break;
			case 'open_prev_doc':
				void this.openLibrary();
				break;
			case 'open_last_document':
				if (this.recent[0]) void this.openHash(this.recent[0].hash);
				else this.flash('No previous document');
				break;
			case 'reload':
				void this.openHash(this.hash, { keepPosition: true });
				break;
			case 'close_document':
			case 'quit':
				this.closeDocument();
				break;
			case 'delete_document':
				this.confirmDelete(this.hash);
				break;

			case 'command':
				this.openPalette();
				break;
			case 'keys_user':
				void this.openConfig(KEYS_USER, false);
				break;
			case 'prefs_user':
				void this.openConfig(PREFS_USER, false);
				break;
			case 'keys':
				this.panel = { kind: 'config', name: 'keys.config (Sioyek defaults + app overrides)', text: `${overrideKeys}\n\n# ---- Sioyek's keys.config (GPLv3) ----\n${sioyekKeys}`, readonly: true, issues: [] };
				break;
			case 'prefs':
				this.panel = { kind: 'config', name: 'prefs.config (defaults)', text: defaultPrefsText(), readonly: true, issues: [] };
				break;

			default:
				if (name.startsWith('open_recent_')) {
					const i = Number(name.slice('open_recent_'.length)) - 1;
					const d = this.recent[i];
					if (d) void this.openHash(d.hash);
					else this.flash(`No recent document ${i + 1}`);
				} else this.flash(`${name}: not implemented`);
		}
	}

	// ================================================================ history (jump list)

	/** Record the current state before a jump, Sioyek style: forward states are discarded. */
	recordJump() {
		if (!this.viewer || !this.hash) return;
		const st = { hash: this.hash, position: this.viewer.position };
		this.jumps.length = this.jumpIdx;
		this.jumps.push(st);
		if (this.jumps.length > HISTORY_MEMORY) this.jumps.shift();
		this.jumpIdx = this.jumps.length;
		void pushHistory(st.hash, st.position);
	}

	private jump(fn: () => void) {
		this.recordJump();
		fn();
	}

	private async historyStep(delta: number, pop: boolean) {
		if (!this.viewer) return;
		if (delta < 0 && this.jumpIdx === this.jumps.length) {
			// Save where we are so next_state can come back.
			this.jumps.push({ hash: this.hash, position: this.viewer.position });
		}
		const target = this.jumpIdx + delta;
		if (target < 0 || target >= this.jumps.length) return this.flash(delta < 0 ? 'Start of history' : 'End of history');
		if (pop) this.jumps.splice(this.jumpIdx);
		this.jumpIdx = target;
		const st = this.jumps[target];
		if (st.hash !== this.hash) await this.openHash(st.hash, { position: st.position, fromHistory: true });
		else this.viewer.goto(st.position);
	}

	// ================================================================ marks

	private async setMarkAt(letter: string) {
		if (!this.viewer) return;
		const existing = this.marks.find((m) => m.letter === letter);
		await setMark(this.hash, letter, this.viewer.position);
		this.marks = await listMarks(this.hash);
		this.flash(`${existing ? 'Moved' : 'Set'} mark ${letter} on page ${this.viewer.position.page + 1}`);
	}

	private async gotoMark(letter: string) {
		const m = await getMark(this.hash, letter);
		if (!m) return this.flash(`Mark ${letter} is not set`);
		this.recordJump();
		if (m.doc !== this.hash) await this.openHash(m.doc, { position: m.position, fromHistory: true });
		else this.viewer?.goto(m.position);
	}

	// ================================================================ table of contents

	private openToc() {
		if (!this.outline.length) return this.flash('This document has no table of contents');
		const items: PickItem[] = this.outline.map((o, i) => ({
			id: String(i),
			label: o.title || '(untitled)',
			hint: o.page >= 0 ? String(o.page + 1) : '',
			indent: o.depth,
		}));
		// Select the entry for the current page.
		let sel = 0;
		const cur = this.viewer?.currentPage ?? 0;
		this.outline.forEach((o, i) => {
			if (o.page >= 0 && o.page <= cur) sel = i;
		});
		this.panel = {
			kind: 'picker',
			title: 'Table of contents',
			placeholder: 'Filter chapters',
			items,
			selected: sel,
			onPick: (it) => {
				const o = this.outline[Number(it.id)];
				this.closePanel();
				if (o.page >= 0) this.jump(() => this.viewer!.gotoPage(o.page));
			},
		};
	}

	private chapter(delta: number) {
		const cur = this.viewer!.currentPage;
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- temporary, not state
		const pages = [...new Set(this.outline.filter((o) => o.page >= 0).map((o) => o.page))].sort((a, b) => a - b);
		if (!pages.length) return this.flash('No chapters');
		let target: number | undefined;
		if (delta > 0) target = pages.filter((p) => p > cur)[delta - 1];
		else {
			const before = pages.filter((p) => p < cur);
			target = before[before.length + delta];
		}
		if (target === undefined) return this.flash(delta > 0 ? 'Last chapter' : 'First chapter');
		this.jump(() => this.viewer!.gotoPage(target));
	}

	// ================================================================ library index

	private textTimer = 0;
	private textGo: (() => void) | null = null;
	/** The document the text worker has open. */
	private textHash = '';

	/**
	 * Start reading the document's text once its first page is sharp (or after 1.5 s):
	 * the text worker would otherwise compete with the first render.
	 */
	private openText(hash: string, pageCount: number, start: number, password?: string) {
		clearTimeout(this.textTimer);
		const v = this.viewer!;
		let done = false;
		const go = () => {
			if (done) return;
			done = true;
			clearTimeout(this.textTimer);
			v.onFirstSharp = undefined;
			this.textGo = null;
			if (this.hash !== hash || !this.text) return;
			// Already open in the text worker (the same document opened again): keep going.
			if (this.textHash === hash) return;
			this.textHash = hash;
			this.text.open(hash, pageCount, start, password);
		};
		if (v.stats.firstSharpMs) return go();
		v.onFirstSharp = go;
		this.textGo = go;
		this.textTimer = window.setTimeout(go, 1500);
	}

	/** Read the next library document's text in the background, for library search. */
	private queueBackgroundIndex(delay: number) {
		clearTimeout(this.indexTimer);
		this.indexTimer = window.setTimeout(() => void this.backgroundIndexNext(), delay);
	}

	private async backgroundIndexNext() {
		if (!this.text) return;
		const docs = await listDocs();
		this.docs = docs;
		const next = docs.find((d) => !d.textDone && d.pageCount > 0 && d.hash !== this.hash && !this.indexSkip.includes(d.hash));
		if (next) this.text.background(next.hash, next.pageCount, next.password);
	}

	/** Leader s: words in every stored PDF, plus highlight and bookmark text. */
	private async openLibrarySearch() {
		this.docs = await listDocs();
		if (!this.docs.length) return this.flash('The library is empty');
		const pending = this.docs.filter((d) => !d.textDone).length;
		const baseNote =
			pending > 0
				? `${pending} of ${this.docs.length} documents are still being read; their results may be incomplete.`
				: `${this.docs.length} documents`;
		let seq = 0;
		let lastTerms: string[] = [];
		const titleOf = titleLookup(this.docs);
		const panel: Extract<Panel, { kind: 'picker' }> = {
			kind: 'picker',
			title: 'Search the library',
			placeholder: 'Words to find in every stored PDF',
			items: [],
			remote: true,
			note: baseNote,
			onQuery: (q) => {
				const my = ++seq;
				lastTerms = tokenize(normalize(q).lower);
				if (!lastTerms.length || !this.text) {
					this.panel = { ...(this.panel as typeof panel), items: [], note: baseNote };
					return;
				}
				void this.text.library(q).then((r) => {
					if (my !== seq || this.panel.kind !== 'picker' || this.panel.onQuery !== panel.onQuery) return;
					const items: PickItem[] = [
						...r.docs.map((d) => ({
							id: `doc:${d.hash}:${d.pages[0]}`,
							label: titleOf(d.hash) ?? d.hash.slice(0, 12),
							detail: `page${d.count > 1 ? 's' : ''} ${d.pages
								.slice(0, 8)
								.map((p) => p + 1)
								.join(', ')}${d.count > 8 ? ', …' : ''}`,
							hint: `${d.count} page${d.count > 1 ? 's' : ''}`,
						})),
						...r.notes.map((n) => ({
							id: `${n.kind === 'highlight' ? 'hl' : 'bm'}:${n.id}`,
							label: n.text,
							detail: `${n.kind} · ${titleOf(n.hash) ?? ''}`,
							hint: String(n.page + 1),
						})),
					];
					this.panel = {
						...(this.panel as typeof panel),
						items,
						note: `${r.docs.length} document${r.docs.length === 1 ? '' : 's'} · ${Math.round(r.ms)} ms${pending ? ` · ${baseNote}` : ''}`,
					};
				}, (e: unknown) => {
					if (my !== seq || this.panel.kind !== 'picker' || this.panel.onQuery !== panel.onQuery) return;
					this.panel = { ...(this.panel as typeof panel), items: [], note: `Search failed: ${e instanceof Error ? e.message : String(e)}` };
				});
			},
			onPick: (it) => {
				this.closePanel();
				const [kind, id, page] = it.id.split(':');
				if (kind === 'doc') void this.openAtMatch(id, Number(page), lastTerms);
				else if (kind === 'hl')
					void listHighlights().then((all) => {
						const h = all.find((x) => String(x.id) === id);
						if (h) void this.gotoHighlight(h);
					});
				else
					void listBookmarks().then((all) => {
						const b = all.find((x) => String(x.id) === id);
						if (!b) return;
						if (b.hash !== this.hash) void this.openHash(b.hash, { position: b.position });
						else this.jump(() => this.viewer!.goto(b.position));
					});
			},
		};
		this.panel = panel;
	}

	/** Open a library search result: the document at the page, with the words highlighted. */
	private async openAtMatch(hash: string, page: number, terms: string[]) {
		const position = { page, x: 0, y: 0 };
		if (hash !== this.hash) await this.openHash(hash, { position });
		else this.jump(() => this.viewer!.goto(position));
		if (hash !== this.hash || !terms.length) return;
		this.search.begin('regex');
		this.search.run(terms.join('|'));
		this.search.commit();
	}

	// ================================================================ search and overlays

	private openSearch(kind: SearchKind) {
		this.search.begin(kind);
		if (kind === 'chapter' && !this.search.scope) return this.flash('This document has no table of contents');
		this.panel = { kind: 'search', search: kind };
	}

	/** The current chapter's pages, from the outline entry at or before the current page. */
	private chapterRange(): [number, number] | null {
		const cur = this.viewer?.currentPage ?? 0;
		const starts = this.outline.map((o) => o.page).filter((p) => p >= 0);
		if (!starts.length) return null;
		const from = Math.max(0, ...starts.filter((p) => p <= cur));
		const after = starts.filter((p) => p > cur);
		const to = after.length ? Math.min(...after) - 1 : this.pageCount - 1;
		return [from, Math.max(from, to)];
	}

	/** Everything drawn over a page. */
	private marksFor(page: number): PageMark[] {
		return [...this.notes.marks(page), ...this.search.marks(page), ...this.selection.marks(page)];
	}

	/** Selection host: a mouse selection finished. */
	onSelected() {
		if (!this.selectHighlight) return;
		void this.highlightSelection(this.prefs.select_highlight_type);
	}

	private async highlightSelection(type: string) {
		const spans = this.selection.spans();
		const h = await this.notes.addHighlight(spans, type);
		this.selection.clear();
		if (h) this.flash(`Highlighted (${type}): ${clip(h.text, 60)}`);
		else this.flash('Nothing to highlight here (no text under the selection)');
	}

	// ================================================================ highlights and bookmarks

	private addHighlightCmd(type: string) {
		if (this.selection.active) return void this.highlightSelection(type);
		const cur = this.notes.current;
		if (cur != null) {
			void this.notes.setType(cur, type).then(() => this.flash(`Highlight type changed to ${type}`));
			return;
		}
		this.flash('Select text with the mouse first, then press h and a letter');
	}

	private deleteHighlightCmd() {
		let id = this.notes.current;
		if (id == null && this.mouse.x >= 0 && this.viewer) {
			const r = this.viewer.scroller.getBoundingClientRect();
			const pt = this.viewer.pointAt(r.left + this.mouse.x, r.top + this.mouse.y);
			id = (pt && this.notes.highlightAt(pt)?.id) ?? null;
		}
		if (id == null) return this.flash('Click a highlight (or jump to one) first');
		void this.notes.deleteHighlight(id).then(() => this.flash('Highlight deleted'));
	}

	private stepHighlight(dir: 1 | -1, type?: string) {
		const h = this.notes.step(dir, type);
		if (!h) return this.flash(type ? `No highlights of type ${type}` : 'No highlights in this document');
		this.recordJump();
		this.notes.reveal(h);
	}

	private async listHighlightsPicker(all: boolean) {
		const list = all ? await listHighlights() : this.notes.highlights;
		if (!list.length) return this.flash(all ? 'No highlights yet' : 'No highlights in this document');
		const titleOf = titleLookup(this.docs);
		const items: PickItem[] = list.map((h) => ({
			id: String(h.id),
			label: h.text || '(no text)',
			detail: `${h.type}${all ? ` · ${titleOf(h.hash) ?? 'unknown document'}` : ''}`,
			hint: String((h.rects[0]?.page ?? 0) + 1),
		}));
		this.panel = {
			kind: 'picker',
			title: all ? 'Highlights in every document' : 'Highlights',
			placeholder: 'Filter highlights',
			items,
			onPick: (it) => {
				this.closePanel();
				const h = list.find((x) => String(x.id) === it.id);
				if (h) void this.gotoHighlight(h);
			},
		};
	}

	async gotoHighlight(h: HighlightRecord) {
		const first = h.rects[0];
		if (!first) return;
		if (h.hash !== this.hash) {
			await this.openHash(h.hash, { position: { page: first.page, x: 0, y: first.r[1] - 60 } });
		} else this.recordJump();
		const local = this.notes.highlights.find((x) => x.id === h.id);
		if (local) this.notes.reveal(local);
	}

	private promptBookmark() {
		const v = this.viewer!;
		const position = v.position;
		this.panel = {
			kind: 'prompt',
			title: `Bookmark on page ${position.page + 1}`,
			placeholder: 'Bookmark text',
			input: 'text',
			initial: this.selection.text ? clip(this.selection.text, 200) : '',
			onSubmit: (text) => {
				this.closePanel();
				const t = text.trim();
				if (!t) return this.flash('Empty bookmark not added');
				void this.notes.addBookmark(t, position).then(() => this.flash(`Bookmarked: ${clip(t, 60)}`));
			},
		};
	}

	private deleteBookmarkCmd() {
		const b = this.notes.nearestBookmark(this.viewer!.position);
		if (!b?.id) return this.flash('No bookmarks in this document');
		void this.notes.deleteBookmark(b.id).then(() => this.flash(`Deleted bookmark: ${clip(b.text, 60)} (page ${b.position.page + 1})`));
	}

	private async listBookmarksPicker(all: boolean) {
		const list = all ? await listBookmarks() : this.notes.bookmarks;
		if (!list.length) return this.flash(all ? 'No bookmarks yet' : 'No bookmarks in this document');
		const titleOf = titleLookup(this.docs);
		const sorted = [...list].sort((a, b) => (a.hash === b.hash ? a.position.page - b.position.page || a.position.y - b.position.y : 0));
		this.panel = {
			kind: 'picker',
			title: all ? 'Bookmarks in every document' : 'Bookmarks',
			placeholder: 'Filter bookmarks',
			items: sorted.map((b) => ({
				id: String(b.id),
				label: b.text,
				detail: all ? (titleOf(b.hash) ?? 'unknown document') : undefined,
				hint: String(b.position.page + 1),
			})),
			onPick: (it) => {
				this.closePanel();
				const b = sorted.find((x) => String(x.id) === it.id);
				if (!b) return;
				if (b.hash !== this.hash) void this.openHash(b.hash, { position: b.position });
				else this.jump(() => this.viewer!.goto(b.position));
			},
		};
	}

	private async copyCmd() {
		try {
			if (await this.selection.copy()) this.flash(`Copied ${this.selection.text.length} characters`);
			else this.flash('Nothing selected');
		} catch {
			this.flash('The browser refused clipboard access');
		}
	}

	// ================================================================ panels

	closePanel() {
		if (this.panel.kind !== 'none') this.panel = { kind: 'none' };
		this.viewer?.scroller.focus({ preventScroll: true });
	}

	private promptPage() {
		this.panel = {
			kind: 'prompt',
			title: `Go to page (1–${this.pageCount})`,
			placeholder: 'Page number',
			input: 'number',
			onSubmit: (v) => {
				const p = parseInt(v, 10);
				this.closePanel();
				if (Number.isFinite(p)) this.jump(() => this.viewer!.gotoPage(p - 1));
			},
		};
	}

	openPalette() {
		const items: PickItem[] = Object.entries(COMMANDS)
			.filter(([, d]) => d.later !== 'dropped')
			.map(([name, d]) => ({
				id: name,
				label: name,
				detail: d.desc + (d.later ? ` (phase ${d.later})` : ''),
				hint: this.keysFor(name),
			}));
		this.panel = {
			kind: 'picker',
			title: 'Commands',
			placeholder: 'Command, or a page number',
			items,
			extra: (q) => {
				const m = /^\s*(\d+)\s*$/.exec(q);
				return m && this.hash ? [{ id: `page:${m[1]}`, label: `Go to page ${m[1]}`, hint: '' }] : [];
			},
			onPick: (it) => {
				this.closePanel();
				if (it.id.startsWith('page:')) {
					const p = Number(it.id.slice(5));
					this.jump(() => this.viewer!.gotoPage(p - 1));
				} else this.run(it.id);
			},
		};
	}

	async openLibrary() {
		this.docs = await listDocs();
		this.storage = await storageEstimate();
		const items: PickItem[] = this.docs.map((d) => ({
			id: d.hash,
			label: d.title || d.fileName,
			detail: `${d.fileName} · ${d.pageCount} pages · ${fmtBytes(d.size)}`,
			hint: d.hash === this.hash ? 'open' : fmtAgo(d.lastOpened),
		}));
		if (!items.length) return this.flash('The library is empty. Press Space o to open a file.');
		this.panel = {
			kind: 'picker',
			title: 'Library',
			placeholder: 'Filter documents (most recent first)',
			items,
			selected: this.docs.length > 1 && this.docs[0].hash === this.hash ? 1 : 0,
			onPick: (it) => {
				this.closePanel();
				if (it.id !== this.hash) void this.openHash(it.id);
			},
		};
	}

	private confirmDelete(hash: string) {
		const d = this.docs.find((x) => x.hash === hash);
		if (!d) return;
		this.panel = {
			kind: 'confirm',
			text: `Delete “${d.title || d.fileName}” from the library, with its marks and history?`,
			onYes: async () => {
				this.closePanel();
				// Records first, so nothing (a quick Space b, a final position save) can still see them.
				this.docs = this.docs.filter((x) => x.hash !== hash);
				this.text?.forget(hash);
				if (this.textHash === hash) this.textHash = '';
				await deleteDocData(hash);
				if (hash === this.hash) this.closeDocument(false);
				await deleteDoc(hash);
				this.docs = await listDocs();
				this.flash('Deleted');
			},
		};
	}

	async openConfig(name: string, readonly: boolean) {
		const text = (await getConfig(name)) ?? (name === KEYS_USER ? KEYS_TEMPLATE : PREFS_TEMPLATE);
		this.panel = { kind: 'config', name, text, readonly, issues: [] };
	}

	/** Validate and save a config file. Returns the issues; saves only when there are none. */
	async saveConfig(name: string, text: string): Promise<ConfigIssue[]> {
		const issues = name === KEYS_USER ? parseKeysConfig(text).issues : parsePrefsConfig(text).issues;
		if (issues.length) {
			this.panel = { kind: 'config', name, text, readonly: false, issues };
			return issues;
		}
		await putConfig(name, text);
		await this.loadConfig();
		this.closePanel();
		this.flash(`Saved ${name}`);
		return [];
	}

	pick(item: PickItem) {
		if (this.panel.kind === 'picker') this.panel.onPick(item);
	}

	filterItems(q: string): PickItem[] {
		if (this.panel.kind !== 'picker') return [];
		const p = this.panel;
		if (p.remote) return p.items;
		const extra = p.extra?.(q) ?? [];
		return [...extra, ...fuzzyFilter(p.items, q, (i) => `${i.label} ${i.detail ?? ''}`)];
	}

	// ================================================================ files

	requestFile() {
		const w = window as unknown as {
			showOpenFilePicker?: (o: object) => Promise<FileSystemFileHandle[]>;
		};
		if (w.showOpenFilePicker) {
			w.showOpenFilePicker({
				types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }],
				excludeAcceptAllOption: false,
			})
				.then(async ([h]) => this.openFile(await h.getFile()))
				.catch(() => {
					/* cancelled */
				});
		} else this.fileInput?.click();
	}

	private hashFile(file: File): Promise<FromHash> {
		if (!this.hashWorker) {
			this.hashWorker = spawnWorker(hashWorkerUrl, 'import');
			this.hashWorker.onmessage = (e: MessageEvent<FromHash>) => {
				const cb = this.hashCalls.get(e.data.id);
				this.hashCalls.delete(e.data.id);
				cb?.(e.data);
			};
		}
		const id = this.nextHashId++;
		return new Promise((resolve) => {
			this.hashCalls.set(id, resolve);
			this.hashWorker!.postMessage({ t: 'import', id, file } satisfies ToHash);
		});
	}

	async openFile(file: File) {
		if (file.type && file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
			return this.flash(`Not a PDF: ${file.name}`);
		}
		if (file.size === 0) return this.flash(`${file.name} is empty (0 bytes)`);
		this.loading = true;
		this.flash(`Opening ${file.name}…`, 60000);
		const r = await this.hashFile(file);
		if (r.t === 'error') {
			this.loading = false;
			return this.flash(`Could not store ${file.name}: ${r.message}`);
		}
		const now = Date.now();
		const existing = await getDoc(r.hash);
		if (!existing) {
			await putDoc({
				hash: r.hash,
				title: file.name.replace(/\.pdf$/i, ''),
				fileName: file.name,
				pageCount: 0,
				size: r.size,
				added: now,
				lastOpened: now,
			});
		}
		localStorage.setItem('vim-pdf-used', '1');
		this.requestPersistence();
		await this.openHash(r.hash);
	}

	async openHash(
		hash: string,
		opts: { position?: Position; keepPosition?: boolean; password?: string; fromHistory?: boolean } = {},
	) {
		if (!this.viewer || !this.pool) return;
		const rec = await getDoc(hash);
		if (!rec) return this.flash('That document is no longer in the library');
		if (this.hash && hash !== this.hash && !opts.fromHistory) this.recordJump();
		this.saveNow();
		this.loading = true;
		const t0 = performance.now();
		const password = opts.password ?? rec.password;
		const res = await this.pool.open(hash, { password, wantInfo: !rec.sizes || !!opts.password });
		if (!res.ok) {
			this.loading = false;
			if (res.reason === 'password') return this.askPassword(hash, !!password);
			if (res.reason === 'missing') return this.flash('The stored copy is missing; open the file again.');
			return this.flash(`Could not open: ${res.message ?? 'damaged file'}`);
		}
		let info = rec;
		if (res.info) {
			info = {
				...rec,
				pageCount: res.info.pageCount,
				sizes: res.info.sizes,
				outline: res.info.outline,
				title: res.info.title?.trim() || rec.title,
				password: opts.password ?? rec.password,
			};
		}
		info = { ...info, lastOpened: Date.now() };
		await putDoc(info);
		if (this.hash && this.hash !== hash) this.pool.close(this.hash);
		const same = hash === this.hash;
		if (!same) {
			this.chars.clear();
			this.search.clear();
			this.textProgress = null;
			this.selection.clear();
			this.notes.reset();
		}
		this.hash = hash;
		this.title = info.title || info.fileName;
		this.outline = info.outline ?? [];
		document.title = `${this.title} — Vim PDF`;
		const pos = opts.position ?? (opts.keepPosition && this.viewer ? this.viewer.position : info.position);
		this.viewer.load(hash, info.sizes!, pos, opts.keepPosition ? this.viewer.zoom : info.zoom);
		// The same document again (reload, a library result in it): its text work goes on.
		this.openText(hash, info.pageCount, pos?.page ?? 0, password);
		this.pageCount = info.pageCount;
		this.docs = await listDocs();
		this.marks = await listMarks(hash);
		await this.notes.load(hash);
		this.loading = false;
		this.message = '';
		if (res.info?.broken.length) {
			const b = res.info.broken;
			this.flash(`${b.length} page${b.length > 1 ? 's' : ''} could not be read (shown grey): ${b.slice(0, 5).map((p) => p + 1).join(', ')}${b.length > 5 ? '…' : ''}`, 8000);
		}
		this.lastJumpMs = performance.now() - t0;
	}

	private askPassword(hash: string, wrong: boolean) {
		this.panel = {
			kind: 'prompt',
			title: wrong ? 'Wrong password. Try again' : 'This PDF needs a password',
			placeholder: 'Password (remembered, unencrypted)',
			input: 'password',
			onSubmit: (pw) => {
				this.closePanel();
				void this.openHash(hash, { password: pw });
			},
		};
	}

	closeDocument(save = true) {
		if (!this.hash) return;
		if (save) this.saveNow();
		this.pool?.close(this.hash);
		this.text?.close();
		this.textHash = '';
		this.chars.clear();
		this.search.clear();
		this.textProgress = null;
		this.selection.clear();
		this.notes.reset();
		this.viewer?.clear();
		this.hash = '';
		this.title = '';
		this.outline = [];
		this.pageCount = 0;
		document.title = 'Vim PDF';
	}

	// ================================================================ persistence

	private queueSave() {
		if (!this.hash) return;
		const since = Date.now() - this.lastSave;
		if (since >= 1000) this.saveNow();
		else if (!this.saveTimer) this.saveTimer = window.setTimeout(() => this.saveNow(), 1000 - since);
	}

	/** Last position: at most once a second while scrolling, and on blur. */
	saveNow() {
		clearTimeout(this.saveTimer);
		this.saveTimer = 0;
		if (!this.hash || !this.viewer || !this.viewer.pageCount) return;
		this.lastSave = Date.now();
		const hash = this.hash;
		const saved: SavedPosition = { position: this.viewer.position, zoom: this.viewer.fit === 'none' ? this.viewer.zoom : null };
		// The IndexedDB write is asynchronous and is lost if the page closes first (a reload
		// right after a jump). This small synchronous copy survives that; it is applied at the
		// next start, and removed once the database has the same position.
		const key = POS_KEY + hash;
		const text = JSON.stringify(saved);
		try {
			localStorage.setItem(key, text);
		} catch {
			/* storage full or disabled: the database write still runs */
		}
		void updateDoc(hash, toPatch(saved)).then(() => {
			if (localStorage.getItem(key) === text) localStorage.removeItem(key);
		});
	}

	/** Positions saved just before the page closed, whose database write may not have landed. */
	private async applyPendingPositions() {
		for (const key of Object.keys(localStorage)) {
			if (!key.startsWith(POS_KEY)) continue;
			try {
				await updateDoc(key.slice(POS_KEY.length), toPatch(JSON.parse(localStorage.getItem(key)!) as SavedPosition));
			} catch {
				/* malformed entry: drop it */
			}
			localStorage.removeItem(key);
		}
	}

	// ================================================================ misc

	flash(msg: string, ms = 3000) {
		this.message = msg;
		clearTimeout(this.msgTimer);
		this.msgTimer = window.setTimeout(() => (this.message = ''), ms);
	}
}

const KEYS_TEMPLATE = `# keys_user.config — your key bindings, in Sioyek's syntax.
# Each line: <command> <keys>. Later lines override defaults on the same keys.
# Chain commands with ";". "unbind <keys>" removes a default binding.
# The leader is written <leader> (Space by default; change it in prefs_user.config).
# Examples:
# next_page               J
# previous_page           K
# open_prev_doc           <leader>b
`;

const PREFS_TEMPLATE = `# prefs_user.config — one "<name> <value>" per line.
# Run the "prefs" command to see every preference with its default.
# which_key_delay 300
`;

/** Shorten text for a status message. */
export function clip(s: string, n: number): string {
	return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export function fmtBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
	if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
	return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function fmtAgo(t: number): string {
	const s = (Date.now() - t) / 1000;
	if (s < 60) return 'just now';
	if (s < 3600) return `${Math.floor(s / 60)} min ago`;
	if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
	return `${Math.floor(s / 86400)} d ago`;
}
