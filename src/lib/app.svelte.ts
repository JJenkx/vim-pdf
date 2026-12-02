// The app controller. Small view state is reactive ($state); large data (documents,
// outline, picker items) is held in $state.raw so Svelte doesn't deep-proxy it.
// The viewer and the key engine are plain TypeScript and live outside Svelte.

import sioyekKeys from '../../third_party/sioyek/keys.config?raw';
import overrideKeys from './keys/overrides.config?raw';
import gridKeys from './keys/grid.config?raw';
import { COMMANDS, laterLabel } from './commands/registry';
import type { LinkInfo, OutlineEntry } from './engine/types';
import { fuzzyFilter } from './fuzzy';
import { fmtDate, titleLookup } from './util';
import { normalize, tokenize } from './text/normalize';
import {
	DEFAULT_PREFS,
	defaultPrefsText,
	LETTERS,
	mergeKeyLayers,
	parseColor,
	parseKeysConfig,
	parsePrefsConfig,
	type Binding,
	type ConfigIssue,
	type Prefs,
} from './keys/config';
import { untrack } from 'svelte';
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
	undeleteDoc,
	updateDoc,
	type DocRecord,
	type HighlightRecord,
	type MarkRecord,
	type PortalRecord,
} from './storage/db';
import { deleteDoc, storageEstimate, storedSize } from './storage/opfs';
import type { Position, Rect } from './viewer/layout';
import { DEFAULT_VIEWER_PREFS, Viewer } from './viewer/viewer';
import { RenderPool } from './workers/pool';
import { TextClient, type TextProgress } from './workers/text-client';
import { PageTextCache } from './text/page-cache';
import { Search, type SearchKind } from './features/search.svelte';
import { Selection } from './features/selection.svelte';
import { Annotations } from './features/annotations.svelte';
import type { PageMark, PagePoint } from './viewer/viewer';
import { Hints, type HintTarget } from './features/hints.svelte';
import { SmartJump, linkAt, type Target } from './features/smart.svelte';
import { HelperView, RegionRenderer } from './features/helper';
import { Portals } from './features/portals.svelte';
import { noteUserAction, openUrl } from './open-url';
import {
	backupName,
	collect,
	deletedSince,
	embedRequest,
	describeSummary,
	emptySummary,
	entryBlob,
	exportStream,
	mergeData,
	PART_BYTES,
	planParts,
	readBackup,
	storedAmong,
	type ImportSummary,
} from './backup/backup';
import { chooseSaveTarget, download, hasSavePicker, pickSaveFile } from './save-file';
import { MACROS_FILE } from './macros/file';
import type { MacroContext, MacroHost, MacroInfo } from './macros/macros';
// The macro sandbox loads only when there are macros.
const macroModule = () => import('./macros/macros');
import { isSafari } from './platform';
import { findRefs } from './text/refs';
import { rangeRects } from './text/rects';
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
	/** Link rectangles are outlined (toggle_highlight). */
	linkHighlight = $state(false);
	/** Fast read: the ends of words fade so their beginnings lead the eye. */
	fastread = $state(false);
	/** Where the helper shows: hidden, a pane beside the document, or its own window. */
	helper: 'off' | 'pane' | 'window' = $state('off');
	/** The first end of a portal being made (portal pressed once). */
	portalSource: { hash: string; position: Position; title: string } | null = $state.raw(null);
	/** The overview's region, drawn by the Overview component. */
	overviewImage: ImageBitmap | null = $state.raw(null);
	/** The overview sits in the bottom half (the reference is in the top half). */
	overviewBottom = $state(false);
	/** Macros defined in macros.js (commands macro_<name>). */
	macroList: MacroInfo[] = $state.raw([]);
	/** When the last backup was exported (ms), 0 if never. */
	lastExport = $state(Number(localStorage.getItem(LAST_EXPORT)) || 0);

	// ---- non-reactive internals
	viewer: Viewer | null = null;
	pool: RenderPool | null = null;
	text: TextClient | null = null;
	/** Character boxes of recently used pages (selection, highlights, matches). */
	/**
	 * The text worker, for a request about the open document (a search, a page's text):
	 * text work starts now if it was waiting for the first sharp page, so the worker
	 * knows the document when the request arrives.
	 */
	textNow(): TextClient | null {
		this.textGo?.();
		return this.text;
	}
	readonly chars = new PageTextCache(() => this.textNow());
	readonly search = new Search(this);
	readonly selection = new Selection(this);
	readonly notes = new Annotations(this);
	readonly hints = new Hints(() => this.viewer);
	readonly smart = new SmartJump(this);
	readonly portals = new Portals(() => this.viewer);
	readonly regions = new RegionRenderer(() => ({ pool: this.pool, hash: this.hash }));
	readonly helperView = new HelperView();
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
	/** The portal whose destination prev_state will update (edit_portal). */
	private editingPortal: PortalRecord | null = null;
	/** Fast-read fades per page (word ends), computed once per page. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a cache, not state
	private fades = new Map<number, PageMark[]>();
	private overviewSeq = 0;
	private helperSeq = 0;
	/** What the helper shows: kept when the main window moves to a document without portals. */
	private helperShown: PortalRecord | null = null;
	private macros: MacroHost | null = null;
	private macrosSource = '';
	private macroSeq = 0;
	private backupInput: HTMLInputElement | null = null;
	/** A document that asked for a password which wasn't given (enter_password). */
	private lockedHash = '';

	constructor() {
		this.engine = new KeyEngine([], { leader: 'space', sequenceTimeout: 1000, holdPrefixes: true });
		this.engine.onInvoke = (inv) => this.invoke(inv);
		this.engine.onPending = (p) => this.setPending(p);
		this.engine.onEscape = () => {
			this.closePanel();
			this.search.hide();
			if (this.selection.active) this.selection.clear();
			this.notes.select(null);
			this.closeOverview();
			if (this.portalSource) {
				this.portalSource = null;
				this.flash('Portal cancelled');
			}
		};
		this.helperView.onWindowClosed = () => {
			if (this.helper === 'window') this.helper = 'off';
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
		this.text = new TextClient(() => this.pool?.wasmModule);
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
		this.viewer.onScrollSettled = () => this.updateHelper();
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
			if (this.overviewImage) this.closeOverview();
			if (this.selection.active) return;
			// A plain click follows a link, or selects a highlight (for delete_highlight).
			const c = this.chars.peek(pt.page);
			const link = c && linkAt(c, pt);
			if (link) return this.followLink(link);
			this.notes.select(this.notes.highlightAt(pt));
			// Boxes not loaded yet: load them and follow a link if one is there.
			if (!c) void this.chars.get(pt.page).then((cc) => {
				const l = linkAt(cc, pt);
				if (l) this.followLink(l);
			});
		});
		// Middle click: smart jump; with Shift, overview (Sioyek's mouse bindings).
		sc.addEventListener('mousedown', (e) => {
			noteUserAction();
			if (e.button === 1) e.preventDefault(); // no autoscroll
		});
		sc.addEventListener('auxclick', (e) => {
			if (e.button !== 1) return;
			e.preventDefault();
			const pt = this.viewer?.pointAt(e.clientX, e.clientY);
			if (pt) void this.smartAt(pt, e.shiftKey ? 'overview' : 'jump');
		});
		sc.addEventListener('mousedown', (e) => e.button === 0 && void this.selection.down(e));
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
			// A pointer over links (only pages whose boxes are loaded; nothing is fetched).
			const pt = this.viewer!.pointAt(e.clientX, e.clientY);
			const c = pt && this.chars.peek(pt.page);
			this.viewer!.scroller.style.cursor = c && pt && linkAt(c, pt) ? 'pointer' : '';
		});
		return () => {
			this.viewer?.destroy();
			this.regions.terminate();
			this.helperView.closeWindow();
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
			this.flash('The library is empty but this app was used before: browser storage may have been cleared. If you have a backup, Space i imports it.', 12000);
		else this.remindExport();
	}

	/** A gentle reminder when there is something to lose and no recent backup. */
	private remindExport() {
		if (!this.docs.length || sessionStorage.getItem('vim-pdf-reminded')) return;
		const days = (Date.now() - (this.lastExport || Number(localStorage.getItem('vim-pdf-first-use')) || Date.now())) / 86_400_000;
		if (!localStorage.getItem('vim-pdf-first-use')) localStorage.setItem('vim-pdf-first-use', String(Date.now()));
		if (days < (isSafari() ? 3 : 7)) return;
		sessionStorage.setItem('vim-pdf-reminded', '1');
		const since = this.lastExport ? `No backup for ${Math.floor(days)} days` : 'No backup yet';
		setTimeout(() => this.flash(`${since}: Space e exports one (annotations, marks and settings; PDFs optional).`, 8000), 1500);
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
		// Macros load in their worker in the background; until then, macro_ bindings are
		// accepted as they are (the editor checks them against macros.js when saving).
		void getConfig(MACROS_FILE).then((s) => this.loadMacros(s ?? ''));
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
		noteUserAction();
		if (this.panel.kind !== 'none') {
			// Panels own the keyboard; their inputs handle Escape themselves.
			return;
		}
		// Keyboard hints take every key while they are shown.
		if (this.hints.active && this.hints.key(e)) {
			e.preventDefault();
			e.stopPropagation();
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
		if (name.startsWith('macro_')) return void this.runMacro(name);
		const def = COMMANDS[name];
		if (!def) return this.flash(`Unknown command: ${name}`);
		const later = laterLabel(def);
		if (later) return this.flash(`${name}: ${later}`);
		const needsDoc = !['command', 'open_document', 'open_prev_doc', 'open_last_document', 'keys_user', 'prefs_user', 'keys', 'prefs', 'toggle_dark_mode', 'toggle_custom_color', 'toggle_statusbar', 'toggle_scrollbar', 'toggle_fullscreen', 'library_search', 'goto_highlight_g', 'goto_bookmark_g', 'export', 'import', 'macros_user', 'execute', 'execute_predefined_command', 'enter_password'].includes(name) && !name.startsWith('open_recent_');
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

			case 'open_link':
				void this.hintLinks();
				break;
			case 'keyboard_select':
				void this.hintSelect();
				break;
			case 'keyboard_smart_jump':
				void this.hintRefs('jump');
				break;
			case 'keyboard_overview':
				void this.hintRefs('overview');
				break;
			case 'smart_jump_under_cursor':
			case 'goto_definition':
				void this.smartAtCursor('jump');
				break;
			case 'overview_under_cursor':
			case 'overview_definition':
				void this.smartAtCursor('overview');
				break;
			case 'portal_to_definition':
				void this.smartAtCursor('portal');
				break;
			case 'next_preview':
				if (this.smart.step(n)) void this.renderOverview();
				else this.flash('No overview open');
				break;
			case 'previous_preview':
				if (this.smart.step(-n)) void this.renderOverview();
				else this.flash('No overview open');
				break;
			case 'goto_overview':
				this.gotoOverview();
				break;
			case 'portal_to_overview': {
				const t = this.smart.current;
				if (!t) this.flash('No overview open');
				else void this.portalTo(t);
				break;
			}
			case 'portal':
				void this.portalCmd();
				break;
			case 'goto_portal':
				void this.gotoPortal(false);
				break;
			case 'edit_portal':
				void this.gotoPortal(true);
				break;
			case 'delete_portal': {
				const p = this.portals.nearest(v!.position);
				if (!p) this.flash('No portals in this document');
				else void this.portals.remove(p).then(() => {
					this.flash(`Deleted the portal on page ${p.srcPos.page + 1}`);
					this.updateHelper();
				});
				break;
			}
			case 'overview_to_portal': {
				const p = this.portals.nearest(v!.position);
				if (!p) this.flash('No portals in this document');
				else {
					this.overviewBottom = false;
					this.smart.show('portal', [{ hash: p.dst, page: p.dstPos.page, y: Math.max(0, p.dstPos.y), snippet: '' }]);
					void this.renderOverview();
				}
				break;
			}
			case 'toggle_highlight':
				this.linkHighlight = !this.linkHighlight;
				v!.refreshMarks();
				break;
			case 'toggle_fastread':
				this.fastread = !this.fastread;
				v!.refreshMarks();
				this.flash(`Fast read: ${this.fastread ? 'on' : 'off'}`);
				break;
			case 'export':
				void this.exportCmd();
				break;
			case 'import':
				this.importCmd();
				break;
			case 'embed_annotations':
				void this.embedCmd();
				break;
			case 'macros_user':
				void this.openConfig(MACROS_FILE, false);
				break;
			case 'execute':
				this.executeCmd();
				break;
			case 'execute_predefined_command': {
				if (!symbol) break;
				const l = symbol.toLowerCase() as (typeof LETTERS)[number];
				const m = (this.prefs[`execute_command_${l}`] ?? '').trim();
				if (!m) this.flash(`execute_command_${l} is not set (prefs_user): name a macro there`);
				else void this.runMacro(m.startsWith('macro_') ? m : `macro_${m}`);
				break;
			}
			case 'open_selected_url':
				this.openSelectedUrl();
				break;
			case 'external_search':
				if (symbol) this.externalSearch(symbol.toLowerCase());
				break;
			case 'enter_password':
				this.enterPassword();
				break;
			case 'toggle_one_window':
				this.setHelper(this.helper === 'off' ? 'pane' : 'off');
				break;
			case 'toggle_window_configuration':
				this.setHelper(this.helper === 'window' ? 'pane' : 'window');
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
		// After edit_portal, going back sets the portal's destination to where you were.
		const editing = this.editingPortal;
		this.editingPortal = null;
		if (editing && delta < 0) {
			const upd = { ...editing, dst: this.hash, dstPos: this.viewer.position, dstZoom: this.viewer.zoom };
			await this.portals.update(upd);
			if (this.helperShown?.id === upd.id) this.helperShown = upd;
			this.flash(`Portal destination set to page ${upd.dstPos.page + 1}`);
		}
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
		const next = docs.find((d) => !d.textDone && !d.missing && d.pageCount > 0 && d.hash !== this.hash && !this.indexSkip.includes(d.hash));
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
		const out = [...this.notes.marks(page), ...this.portals.marks(page)];
		if (this.linkHighlight || this.fastread) {
			const c = this.chars.peekOrLoad(page);
			if (c && this.linkHighlight) for (const l of c.links ?? []) out.push({ r: l.rect, cls: 'm-link' });
			if (c && this.fastread) out.push(...this.fadesFor(page));
		}
		out.push(...this.search.marks(page), ...this.selection.marks(page), ...this.hints.marks(page));
		return out;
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

	// ================================================================ links, smart jump, overview

	/** Follow a link: a page in this document, or a web or mail address in a new tab. */
	private followLink(l: LinkInfo) {
		if (l.page >= 0) {
			if (l.y == null) this.jump(() => this.viewer!.gotoPage(l.page));
			else this.gotoTarget({ hash: this.hash, page: l.page, y: l.y, snippet: '' });
			return;
		}
		if (!l.uri) return;
		const r = openUrl(l.uri);
		if (r === 'opened') this.flash(`Opened ${clip(l.uri, 80)} in a new tab`);
		else if (r === 'not-allowed') this.flash(`Not opened (only web and mail links are): ${clip(l.uri, 80)}`);
		else this.flash('Press the key again to open the link');
	}

	/** Points between the top of the screen and a target placed by a jump. */
	private get targetMargin() {
		const v = this.viewer;
		return v ? (v.scroller.clientHeight * 0.15) / v.zoom : 60;
	}

	/** Jump to a target (recorded in the history), opening its document when needed. */
	private gotoTarget(t: Target) {
		const v = this.viewer;
		if (!v) return;
		const position = { page: t.page, x: t.hash === this.hash ? v.position.x : 0, y: t.y - this.targetMargin };
		if (t.hash !== this.hash) {
			this.recordJump();
			void this.openHash(t.hash, { position, fromHistory: true });
		} else this.jump(() => v.goto(position));
	}

	private applySmart(res: { what: string; targets: Target[] } | null, mode: 'jump' | 'overview' | 'portal') {
		if (!res) return this.flash('No reference here');
		const [first] = res.targets;
		if (!first) {
			const tp = this.textProgress;
			const reading = tp && !tp.done ? ` yet: ${tp.known} of ${tp.total} pages read so far` : '';
			return this.flash(`Can’t find where ${res.what} points${reading}`);
		}
		if (mode === 'jump') {
			this.gotoTarget(first);
			const more = res.targets.length > 1 ? ` (1 of ${res.targets.length}; an overview shows the others)` : '';
			this.flash(`${res.what}: page ${first.page + 1}${more}`);
		} else if (mode === 'overview') {
			this.smart.show(res.what, res.targets);
			void this.renderOverview();
		} else void this.portalTo(first);
	}

	/** Place the overview in the half of the screen away from a reference. */
	private placeOverview(page: number, r: Rect) {
		const c = this.viewer?.clientRect(page, r);
		const b = this.viewer?.scroller.getBoundingClientRect();
		this.overviewBottom = !!c && !!b && (c.top + c.bottom) / 2 < (b.top + b.bottom) / 2;
	}

	private async smartAt(pt: PagePoint, mode: 'jump' | 'overview' | 'portal') {
		this.placeOverview(pt.page, [pt.x, pt.y, pt.x, pt.y]);
		this.applySmart(await this.smart.resolveAt(pt), mode);
	}

	/** The reference under the mouse, or at the start of the selection. */
	private async smartAtCursor(mode: 'jump' | 'overview' | 'portal') {
		const v = this.viewer!;
		const sel = this.selection.spans()[0];
		if (sel) {
			const r = this.selection.marks(sel.page)[0]?.r;
			if (r) this.placeOverview(sel.page, r);
			return this.applySmart(await this.smart.resolveIndex(sel.page, sel.start), mode);
		}
		if (this.mouse.x >= 0) {
			const r = v.scroller.getBoundingClientRect();
			const pt = v.pointAt(r.left + this.mouse.x, r.top + this.mouse.y);
			if (pt) return this.smartAt(pt, mode);
		}
		this.flash(`Point at a reference with the mouse, or use hints (${this.keysFor('keyboard_smart_jump') || 'keyboard_smart_jump'})`);
	}

	/** Sizes and password for rendering a region of a document. */
	private async regionDoc(hash: string) {
		if (hash === this.hash && this.viewer) return { hash, sizes: [...this.viewer.rawPageSizes] };
		const rec = await getDoc(hash);
		return rec?.sizes ? { hash, password: rec.password, sizes: rec.sizes } : null;
	}

	private async renderOverview() {
		const t = this.smart.current;
		const v = this.viewer;
		if (!t || !v) return;
		const my = ++this.overviewSeq;
		const doc = await this.regionDoc(t.hash);
		if (!doc || my !== this.overviewSeq) return;
		const sc = v.scroller;
		const w = Math.max(200, Math.min(sc.clientWidth - 32, (doc.sizes[t.page]?.w ?? 600) * v.zoom));
		const h = Math.round(sc.clientHeight * 0.42);
		const bmp = await this.regions.render(doc, t.page, t.y, w, h);
		if (my !== this.overviewSeq || !this.smart.overview) return bmp?.close();
		this.overviewImage?.close();
		this.overviewImage = bmp;
	}

	closeOverview() {
		this.overviewSeq++;
		this.smart.close();
		this.overviewImage?.close();
		this.overviewImage = null;
	}

	gotoOverview() {
		const t = this.smart.current;
		if (!t) return this.flash('No overview open');
		this.closeOverview();
		this.gotoTarget(t);
	}

	// ================================================================ keyboard hints

	/** The visible pages with their text and links. */
	private async visibleChars() {
		const pages = this.viewer?.visiblePages() ?? [];
		const cs = await Promise.all(pages.map((p) => this.chars.get(p)));
		return pages.map((page, i) => ({ page, c: cs[i] }));
	}

	private async hintLinks() {
		const v = this.viewer!;
		const targets: HintTarget<LinkInfo>[] = [];
		for (const { page, c } of await this.visibleChars())
			for (const l of c.links ?? []) if (v.onScreen(page, l.rect)) targets.push({ page, r: l.rect, data: l });
		if (!this.hints.start('open link', targets, (t) => this.followLink(t.data))) this.flash('No links on screen');
	}

	private async hintSelect() {
		const v = this.viewer!;
		const words: HintTarget<{ page: number; start: number; end: number }>[] = [];
		const lengths: Record<number, number> = {};
		for (const { page, c } of await this.visibleChars()) {
			lengths[page] = c.text.length;
			for (const m of c.text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_'’-]*/gu)) {
				const r = rangeRects(c, m.index, m.index + m[0].length)[0];
				if (r && v.onScreen(page, r)) words.push({ page, r, data: { page, start: m.index, end: m.index + m[0].length } });
			}
		}
		if (!words.length) return this.flash('No text on screen');
		this.hints.start('select from', words, (a) => {
			this.hints.start('select to', words, (b) => {
				const [s, e] = a.data.page < b.data.page || (a.data.page === b.data.page && a.data.start <= b.data.start) ? [a.data, b.data] : [b.data, a.data];
				const spans = [];
				for (let p = s.page; p <= e.page; p++)
					spans.push({ page: p, start: p === s.page ? s.start : 0, end: p === e.page ? e.end : (lengths[p] ?? 0) });
				void this.selection.select(spans).then(() => this.flash(`Selected ${this.selection.text.length} characters`));
			});
		});
	}

	/** Hints over references and internal links, for smart jump or overview. */
	private async hintRefs(mode: 'jump' | 'overview') {
		const v = this.viewer!;
		type Data = { page: number; index: number; link?: LinkInfo };
		const targets: HintTarget<Data>[] = [];
		const overlaps = (a: number[], b: number[]) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
		for (const { page, c } of await this.visibleChars()) {
			for (const l of c.links ?? []) if (l.page >= 0 && v.onScreen(page, l.rect)) targets.push({ page, r: l.rect, data: { page, index: -1, link: l } });
			for (const ref of findRefs(c.text)) {
				const r = rangeRects(c, ref.start, ref.end)[0];
				if (!r || !v.onScreen(page, r) || targets.some((t) => t.page === page && overlaps(t.r, r))) continue;
				targets.push({ page, r, data: { page, index: ref.start } });
			}
		}
		const ok = this.hints.start(mode === 'jump' ? 'smart jump' : 'overview', targets, (t) => {
			const d = t.data;
			this.placeOverview(t.page, t.r);
			if (d.link) {
				const l = d.link;
				this.applySmart({ what: 'link', targets: [{ hash: this.hash, page: l.page, y: l.y ?? 0, snippet: '' }] }, mode);
			} else void this.smart.resolveIndex(d.page, d.index).then((res) => this.applySmart(res, mode));
		});
		if (!ok) this.flash('No references or links on screen');
	}

	/** Fast read: fade the ends of words (computed once per page). */
	private fadesFor(page: number): PageMark[] {
		let f = this.fades.get(page);
		if (f) return f;
		const c = this.chars.peek(page);
		if (!c) return [];
		f = [];
		for (const m of c.text.matchAll(/\p{L}{2,}/gu)) {
			const len = m[0].length;
			const keep = len <= 3 ? 1 : Math.ceil(len * 0.4);
			for (const r of rangeRects(c, m.index + keep, m.index + len)) f.push({ r, cls: 'm-fade' });
		}
		this.fades.set(page, f);
		if (this.fades.size > 64) this.fades.delete(this.fades.keys().next().value!);
		return f;
	}

	// ================================================================ portals and the helper

	private async portalCmd() {
		const v = this.viewer!;
		if (!this.portalSource) {
			this.portalSource = { hash: this.hash, position: v.position, title: this.title };
			this.flash(`Portal from page ${v.position.page + 1}: go to the destination and press ${this.keysFor('portal') || 'portal'} again`, 8000);
			return;
		}
		const src = this.portalSource;
		this.portalSource = null;
		await this.createPortal(src.hash, src.position, this.hash, v.position, v.zoom);
	}

	private async portalTo(t: Target) {
		const v = this.viewer!;
		await this.createPortal(this.hash, v.position, t.hash, { page: t.page, x: 0, y: t.y - this.targetMargin }, v.zoom);
	}

	private async createPortal(src: string, srcPos: Position, dst: string, dstPos: Position, dstZoom: number) {
		const p = await this.portals.add({ src, srcPos, dst, dstPos, dstZoom });
		const where = src === dst ? '' : ' (another document)';
		const tip = this.helper === 'off' ? `; ${this.keysFor('toggle_one_window') || this.keysFor('toggle_window_configuration') || 'toggle_one_window'} shows it` : '';
		this.flash(`Portal from page ${srcPos.page + 1} to page ${dstPos.page + 1}${where}${tip}`, 5000);
		if (src === this.hash) {
			this.helperShown = p;
			this.updateHelper(true);
		}
	}

	private async gotoPortal(edit: boolean) {
		const v = this.viewer!;
		const p = this.portals.nearest(v.position);
		if (!p) return this.flash('No portals in this document');
		this.recordJump();
		if (p.dst !== this.hash) await this.openHash(p.dst, { position: p.dstPos, fromHistory: true });
		else v.goto(p.dstPos);
		if (edit) {
			this.editingPortal = p;
			this.flash(`Editing the portal: move to its new destination, then press ${this.keysFor('prev_state') || 'prev_state'}`, 8000);
		}
	}

	private setHelper(mode: 'off' | 'pane' | 'window') {
		if (mode === 'window') {
			if (!this.helperView.popOut()) return this.flash('The browser blocked the helper window: allow pop-ups for this site');
			this.helper = 'window';
			this.helperKey = '';
			this.updateHelper(true);
			return;
		}
		if (this.helper === 'window') this.helperView.closeWindow();
		this.helper = mode;
	}

	/** The helper pane mounted (App.svelte). */
	mountHelper(el: HTMLElement) {
		return untrack(() => {
			const off = this.helperView.mountPane(el);
			this.helperKey = '';
			requestAnimationFrame(() => this.updateHelper(true));
			return off;
		});
	}

	private helperKey = '';

	/** Show the destination of the portal nearest the current position. */
	updateHelper(force = false) {
		if (this.helper === 'off' || !this.viewer) return;
		const near = this.hash ? this.portals.nearest(this.viewer.position) : null;
		if (near) this.helperShown = near;
		void this.drawHelper(force);
	}

	private async drawHelper(force: boolean) {
		const p = this.helperShown;
		const { w, h } = this.helperView.size();
		const key = p ? `${p.id}|${p.dst}|${p.dstPos.page}|${p.dstPos.y}|${w}|${h}` : `none|${w}`;
		if (!force && key === this.helperKey) return;
		this.helperKey = key;
		const my = ++this.helperSeq;
		if (!p) return this.helperView.show(null, `No portal here. Press ${this.keysFor('portal') || 'portal'}, go to the destination, press it again.`);
		const doc = await this.regionDoc(p.dst);
		if (my !== this.helperSeq) return;
		if (!doc) return this.helperView.show(null, 'The destination is no longer in the library');
		const bmp = await this.regions.render(doc, p.dstPos.page, Math.max(0, p.dstPos.y), w, h, 0);
		if (my !== this.helperSeq) return bmp?.close();
		const other = p.dst !== this.hash ? `${titleLookup(this.docs)(p.dst) ?? 'another document'} · ` : '';
		this.helperView.show(bmp, `${other}page ${p.dstPos.page + 1} (portal from page ${p.srcPos.page + 1})`);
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

	/** Counts closed panels: a panel opened by another one (palette → macro list) starts afresh. */
	panelSeq = $state(0);

	closePanel() {
		if (this.panel.kind !== 'none') {
			this.panel = { kind: 'none' };
			this.panelSeq++;
		}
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
			}))
			.concat(this.macroList.map((m) => ({ id: m.command, label: m.command, detail: m.desc || 'Macro (macros.js)', hint: this.keysFor(m.command) })));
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
			detail: `${d.fileName} · ${d.missing ? 'PDF missing: open the file once' : `${d.pageCount} pages · ${fmtBytes(d.size)}`}`,
			hint: d.hash === this.hash ? 'open' : fmtAgo(d.lastOpened),
		}));
		if (!items.length) return this.flash('The library is empty. Press Space o to open a file.');
		this.panel = {
			kind: 'picker',
			title: 'Library',
			placeholder: 'Filter documents (most recent first)',
			items,
			note: this.lastExport ? `Last backup: ${fmtDate(this.lastExport)} (Space e exports)` : 'No backup yet: Space e exports one',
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
		const text =
			(await getConfig(name)) ??
			(name === KEYS_USER ? KEYS_TEMPLATE : name === MACROS_FILE ? (await macroModule()).MACROS_TEMPLATE : PREFS_TEMPLATE);
		this.panel = { kind: 'config', name, text, readonly, issues: [] };
	}

	/** Validate and save a config file. Returns the issues; saves only when there are none. */
	async saveConfig(name: string, text: string): Promise<ConfigIssue[]> {
		let issues: ConfigIssue[];
		if (name === MACROS_FILE) issues = await this.checkMacros(text);
		else if (name === KEYS_USER) issues = parseKeysConfig(text, this.macroList.map((m) => m.command)).issues;
		else issues = parsePrefsConfig(text).issues;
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

	// ================================================================ backups

	private backupName(part?: [number, number]) {
		return backupName(Date.now(), part);
	}

	/** Leader e: export, with or without the PDFs. */
	private async exportCmd() {
		const docs = await listDocs();
		const stored = docs.filter((d) => !d.missing);
		const bytes = stored.reduce((a, d) => a + d.size, 0);
		const mb = (n: number) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} kB` : `${(n / 1e6).toFixed(n < 1e8 ? 1 : 0)} MB`);
		const parts = hasSavePicker() ? 1 : planParts(stored).length;
		this.panel = {
			kind: 'picker',
			title: 'Export a backup',
			placeholder: 'Choose what to include',
			note: this.lastExport ? `Last export: ${fmtDate(this.lastExport, true)}` : 'Never exported from this browser',
			items: [
				{ id: 'data', label: 'Annotations, marks and settings', detail: 'Small. The PDFs must be opened again on the other machine.', hint: '' },
				{
					id: 'pdfs',
					label: `Everything, with the PDFs (${stored.length} files, ${mb(bytes)})`,
					detail: parts > 1 ? `Saved as ${parts} files of up to ${PART_BYTES / 1024 / 1024} MB each (this browser builds them in memory)` : 'One file',
					hint: '',
				},
			],
			onPick: (it) => {
				this.closePanel();
				void this.exportBackup(it.id === 'pdfs' ? stored : []);
			},
		};
	}

	/** Write the backup (call straight from the keypress or click: the save picker needs it). */
	async exportBackup(pdfDocs: { hash: string; size: number }[]) {
		try {
			if (hasSavePicker()) {
				// Chromium: one file, streamed to disk.
				const h = await pickSaveFile(this.backupName(), 'Vim PDF backup', 'application/zip', '.vimpdf');
				if (!h) return this.flash('Export cancelled');
				this.flash('Exporting…', 600_000);
				const data = await collect(__APP_VERSION__);
				await exportStream(
					data,
					pdfDocs.map((d) => d.hash),
				).pipeTo(await h.createWritable());
				this.exported(`Exported to ${h.name}`);
				return;
			}
			this.flash('Exporting…', 600_000);
			const data = await collect(__APP_VERSION__);
			const plan = pdfDocs.length ? planParts(pdfDocs) : [[]];
			for (let i = 0; i < plan.length; i++) {
				if (plan.length > 1) this.flash(`Exporting part ${i + 1} of ${plan.length}…`, 600_000);
				const blob = await new Response(exportStream(data, plan[i])).blob();
				download(blob, this.backupName([i + 1, plan.length]));
			}
			this.exported(plan.length > 1 ? `Exported ${plan.length} files to your downloads` : `Exported ${this.backupName()} to your downloads`);
		} catch (e) {
			this.flash(`Export failed: ${e instanceof Error ? e.message : String(e)}`, 10000);
		}
	}

	private exported(msg: string) {
		this.lastExport = Date.now();
		localStorage.setItem(LAST_EXPORT, String(this.lastExport));
		this.flash(msg, 6000);
	}

	/** Leader i: choose backup files (several parts at once is fine). */
	private importCmd() {
		const input = document.createElement('input');
		input.type = 'file';
		input.accept = '.vimpdf,application/zip';
		input.multiple = true;
		input.onchange = () => {
			const files = [...(input.files ?? [])];
			this.backupInput = null;
			if (files.length) void this.importBackups(files);
		};
		// Kept referenced until the choice is made.
		this.backupInput = input;
		input.click();
	}

	async importBackups(files: File[]) {
		const sum = emptySummary();
		this.loading = true;
		try {
			for (const file of files) {
				this.flash(`Importing ${file.name}…`, 600_000);
				try {
					await this.importOne(file, sum);
				} catch (e) {
					sum.problems.push(`${file.name}: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
		} finally {
			this.loading = false;
		}
		this.docs = await listDocs();
		await this.loadConfig();
		if (this.hash) {
			this.marks = await listMarks(this.hash);
			await this.notes.load(this.hash);
			await this.portals.load(this.hash);
			this.updateHelper();
		}
		if (this.docs.length) localStorage.setItem('vim-pdf-used', '1');
		this.queueBackgroundIndex(2000);
		this.flash(describeSummary(sum), sum.problems.length ? 15000 : 8000);
		if (!this.hash && this.docs[0] && !this.docs[0].missing) await this.openHash(this.docs[0].hash);
	}

	private async importOne(file: File, sum: ImportSummary) {
		const { data, pdfs } = await readBackup(file);
		const skip = await deletedSince(data);
		for (const [hash, entry] of pdfs) {
			if (skip.has(hash) || (await storedSize(hash)) === entry.size) continue;
			const r = await this.hashFile(new File([await entryBlob(file, entry)], `${hash}.pdf`, { type: 'application/pdf' }));
			if (r.t === 'error') {
				sum.problems.push(`a PDF could not be stored (${r.message})`);
				continue;
			}
			if (r.hash !== hash) {
				// Damaged in the backup: don't keep it under another name.
				if (!(await getDoc(r.hash))) await deleteDoc(r.hash);
				sum.problems.push('a PDF in the backup is damaged');
				continue;
			}
			sum.pdfs++;
		}
		await mergeData(data, await storedAmong(data), skip, sum);
	}

	// ================================================================ embedding

	/** A copy of the open PDF with its highlights and bookmarks as standard annotations. */
	private async embedCmd() {
		const hash = this.hash;
		const pool = this.pool;
		if (!hash || !pool) return;
		const name = `${this.title.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'document'} (annotated).pdf`;
		// Ask where first, while the keypress still counts (the save picker needs it).
		const target = await chooseSaveTarget(name, 'PDF', 'application/pdf', '.pdf');
		if (!target) return this.flash('Cancelled');
		const [hls, bms, rec] = await Promise.all([listHighlights(hash), listBookmarks(hash), getDoc(hash)]);
		if (!hls.length && !bms.length) return this.flash('This document has no highlights or bookmarks to embed');
		const req = embedRequest(hls, bms, (t) => parseColor(this.prefs[`highlight_color_${t as (typeof LETTERS)[number]}`] ?? '1 1 0'));
		this.flash('Embedding annotations…', 120_000);
		try {
			const bytes = await pool.embed(hash, rec?.password, req);
			await target.write(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }));
			this.flash(`Saved ${target.name} (${hls.length} highlights, ${bms.length} bookmarks)`, 6000);
		} catch (e) {
			this.flash(`Could not embed the annotations: ${e instanceof Error ? e.message : String(e)}`, 10000);
		}
	}

	// ================================================================ macros

	private async loadMacros(source: string) {
		// The same text is already loaded, or loading (or failed the same way).
		if (source === this.macrosSource) return;
		const seq = ++this.macroSeq;
		this.macros?.terminate();
		this.macros = null;
		this.macrosSource = source;
		this.macroList = [];
		if (!source.trim()) return;
		const { MacroHost, MacroError } = await macroModule();
		if (seq !== this.macroSeq) return;
		const host = new MacroHost(source, (m, a) => this.macroCall(m, a));
		this.macros = host;
		try {
			const list = await host.load();
			if (seq === this.macroSeq) this.macroList = list;
		} catch (e) {
			if (seq !== this.macroSeq) return;
			this.macros = null;
			this.flash(`macros.js${e instanceof MacroError && e.line ? `, line ${e.line}` : ''}: ${e instanceof Error ? e.message : String(e)}`, 10000);
		}
	}

	/** Load macros.js as edited; it becomes the live set if it loads. */
	private async checkMacros(text: string): Promise<ConfigIssue[]> {
		if (!text.trim()) {
			await this.loadMacros('');
			return [];
		}
		const { MacroHost, MacroError } = await macroModule();
		const host = new MacroHost(text, (m, a) => this.macroCall(m, a));
		try {
			const list = await host.load();
			this.macroSeq++; // supersedes any load still under way
			this.macros?.terminate();
			this.macros = host;
			this.macrosSource = text;
			this.macroList = list;
			return [];
		} catch (e) {
			host.terminate();
			// Line 0: not known.
			return [{ line: e instanceof MacroError && e.line ? e.line : 0, message: e instanceof Error ? e.message : String(e) }];
		}
	}

	async runMacro(command: string) {
		const host = this.macros;
		if (!host || !this.macroList.some((m) => m.command === command))
			return this.flash(`No macro ${command.slice('macro_'.length)} in macros.js (macros_user edits it)`);
		const v = this.viewer;
		const rec = this.hash ? this.docs.find((d) => d.hash === this.hash) : undefined;
		const ctx: MacroContext = {
			doc: this.hash ? { title: this.title, fileName: rec?.fileName ?? '', hash: this.hash, pageCount: this.pageCount } : null,
			page: v && this.hash ? v.position.page : 0,
			selection: this.selection.text ?? '',
			zoom: v?.zoom ?? 1,
			marks: this.marks.map((m) => ({ letter: m.letter, page: m.position.page })),
		};
		try {
			await host.run(command, ctx);
		} catch (e) {
			this.flash(`${command}: ${e instanceof Error ? e.message : String(e)}`, 8000);
		}
	}

	/** A macro's call into the app. Arguments come from user code: check them. */
	private async macroCall(method: string, args: unknown[]): Promise<unknown> {
		const v = this.viewer;
		switch (method) {
			case 'goto': {
				const p = Number(args[0]);
				if (!v || !this.hash) throw new Error('no document open');
				if (!Number.isInteger(p) || p < 0 || p >= this.pageCount) throw new Error(`page must be 0 to ${this.pageCount - 1}`);
				this.jump(() => v.gotoPage(p));
				return;
			}
			case 'run': {
				const name = String(args[0]);
				if (name.startsWith('macro_') || !(name in COMMANDS)) throw new Error(`unknown command ${name}`);
				const n = args[1] == null ? null : Number(args[1]);
				this.run(name, n !== null && Number.isInteger(n) && n > 0 ? n : null);
				return;
			}
			case 'copy':
				await navigator.clipboard.writeText(String(args[0] ?? ''));
				return;
			case 'flash':
				this.flash(String(args[0] ?? '').slice(0, 300), 5000);
				return;
			case 'openUrl': {
				const r = openUrl(String(args[0] ?? ''));
				if (r === 'not-allowed') throw new Error('only http, https and mailto links can be opened');
				if (r === 'no-action') throw new Error('links open only right after a key or click');
				return;
			}
			case 'pageText': {
				const p = Number(args[0]);
				const text = this.hash ? this.textNow() : null;
				if (!text) throw new Error('no document open');
				if (!Number.isInteger(p) || p < 0 || p >= this.pageCount) throw new Error(`page must be 0 to ${this.pageCount - 1}`);
				return (await text.page(p)).text;
			}
		}
		throw new Error(`unknown function ${method}`);
	}

	/** "execute": pick a macro. */
	private executeCmd() {
		if (!this.macroList.length) return this.flash('No macros yet: macros_user opens macros.js, with an example');
		this.panel = {
			kind: 'picker',
			title: 'Run a macro',
			placeholder: 'Macro',
			items: this.macroList.map((m) => ({ id: m.command, label: m.command.slice('macro_'.length), detail: m.desc, hint: this.keysFor(m.command) })),
			onPick: (it) => {
				this.closePanel();
				void this.runMacro(it.id);
			},
		};
	}

	// ================================================================ links out

	private openSelectedUrl() {
		let t = (this.selection.text ?? '').trim().replace(/\s+/g, '');
		if (!t) return this.flash('Select a URL first');
		// A bare address ("example.org/page", "doi.org/…") gets https://.
		if (!/^[a-z][a-z0-9+.-]*:/i.test(t)) t = /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(t) ? `mailto:${t}` : `https://${t}`;
		this.reportOpen(openUrl(t), t);
	}

	private externalSearch(letter: string) {
		const tpl = (this.prefs[`search_url_${letter as (typeof LETTERS)[number]}`] ?? '').trim();
		if (!tpl) return this.flash(`search_url_${letter} is not set (prefs_user)`);
		const q = (this.selection.text ?? '').trim().replace(/\s+/g, ' ');
		if (!q) return this.flash('Select some text to search for');
		const url = tpl.includes('%s') ? tpl.replaceAll('%s', encodeURIComponent(q)) : tpl + encodeURIComponent(q);
		this.reportOpen(openUrl(url), url);
	}

	private reportOpen(r: ReturnType<typeof openUrl>, url: string) {
		if (r === 'not-allowed') this.flash(`Not a web or mail link: ${url.slice(0, 80)}`);
		else if (r === 'no-action') this.flash('Links open only from a key or click');
		else this.flash(`Opened ${url.slice(0, 80)}`);
	}

	// ================================================================ password

	private enterPassword() {
		const hash = this.lockedHash || this.hash;
		if (!hash) return this.flash('No document open');
		if (hash === this.lockedHash) return this.askPassword(hash, false);
		this.panel = {
			kind: 'prompt',
			title: 'Password for this document',
			placeholder: 'Password (remembered, unencrypted)',
			input: 'password',
			onSubmit: (pw) => {
				this.closePanel();
				void this.openHash(hash, { password: pw });
			},
		};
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
		if (/\.vimpdf$/i.test(file.name)) return this.importBackups([file]);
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
		if (existing?.missing) await updateDoc(r.hash, { missing: undefined });
		if (!existing) {
			await undeleteDoc(r.hash);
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
			if (res.reason === 'missing')
				return this.flash(
					rec.missing
						? 'This PDF came from a backup without its file: open the file once (Space o) and it joins its annotations.'
						: 'The stored copy is missing; open the file again.',
					8000,
				);
			return this.flash(`Could not open: ${res.message ?? 'damaged file'}`);
		}
		if (this.lockedHash === hash) this.lockedHash = '';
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
			this.hints.cancel();
			this.closeOverview();
			this.fades.clear();
			this.editingPortal = null;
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
		await this.portals.load(hash);
		this.updateHelper();
		this.loading = false;
		this.message = '';
		if (res.info?.broken.length) {
			const b = res.info.broken;
			this.flash(`${b.length} page${b.length > 1 ? 's' : ''} could not be read (shown grey): ${b.slice(0, 5).map((p) => p + 1).join(', ')}${b.length > 5 ? '…' : ''}`, 8000);
		}
		this.lastJumpMs = performance.now() - t0;
	}

	private askPassword(hash: string, wrong: boolean) {
		this.lockedHash = hash;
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
		this.portals.reset();
		this.hints.cancel();
		this.closeOverview();
		this.fades.clear();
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

const LAST_EXPORT = 'vim-pdf-last-export';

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
