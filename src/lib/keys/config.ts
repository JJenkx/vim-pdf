// Sioyek-style config files: keys(_user).config and prefs(_user).config.

import { isKnownCommand } from '../commands/registry';
import { KeyParseError, parseKeys, type KeyToken } from './keyspec';

export interface Binding {
	commands: string[];
	keys: KeyToken[];
	/** Source text of the keys, for display. */
	keysText: string;
	line: number;
}

export interface ConfigIssue {
	/** 1-based; 0 when the line is not known. */
	line: number;
	message: string;
}

export interface ParsedKeys {
	bindings: Binding[];
	unbinds: { keys: KeyToken[]; line: number }[];
	issues: ConfigIssue[];
}

const seqId = (keys: KeyToken[]) => keys.join('\u0001');

/** Parse a keys config. Unknown commands and duplicate bindings are reported by line. */
/** `macros`: the macro commands defined, to check macro_ bindings against (any well-formed name without it). */
export function parseKeysConfig(text: string, macroNames?: Iterable<string>): ParsedKeys {
	const macros = macroNames ? new Set(macroNames) : undefined;
	const bindings: Binding[] = [];
	const unbinds: { keys: KeyToken[]; line: number }[] = [];
	const issues: ConfigIssue[] = [];
	const seen = new Map<string, number>();
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const lineNo = i + 1;
		const raw = lines[i].trim();
		if (!raw || raw.startsWith('#')) continue;
		const m = /^(\S+)\s+(\S+)\s*$/.exec(raw);
		if (!m) {
			issues.push({ line: lineNo, message: 'expected "<command> <keys>"' });
			continue;
		}
		const [, cmdText, keysText] = m;
		let keys: KeyToken[];
		try {
			keys = parseKeys(keysText);
		} catch (e) {
			issues.push({ line: lineNo, message: e instanceof KeyParseError ? e.message : String(e) });
			continue;
		}
		if (cmdText === 'unbind') {
			unbinds.push({ keys, line: lineNo });
			continue;
		}
		const commands = cmdText.split(';').filter(Boolean);
		const unknown = commands.filter((c) => !isKnownCommand(c, macros));
		if (unknown.length) {
			issues.push({ line: lineNo, message: `unknown command${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}` });
			continue;
		}
		const id = seqId(keys);
		const prev = seen.get(id);
		if (prev !== undefined) issues.push({ line: lineNo, message: `${keysText} is already bound on line ${prev}` });
		seen.set(id, lineNo);
		bindings.push({ commands, keys, keysText, line: lineNo });
	}
	return { bindings, unbinds, issues };
}

/**
 * Merge config layers in order (Sioyek defaults, app overrides, user file). A later
 * binding on the same key sequence replaces an earlier one; "unbind" removes it.
 */
export function mergeKeyLayers(layers: ParsedKeys[]): Binding[] {
	const map = new Map<string, Binding>();
	for (const layer of layers) {
		for (const u of layer.unbinds) map.delete(seqId(u.keys));
		for (const b of layer.bindings) {
			const id = seqId(b.keys);
			map.delete(id); // keep insertion order = latest definition
			map.set(id, b);
		}
	}
	return [...map.values()];
}

/** Rewrite the leader in bindings: "<leader>" tokens stay symbolic; the engine maps the key. */
export function keysFor(bindings: Binding[], command: string): Binding[] {
	return bindings.filter((b) => b.commands.length === 1 && b.commands[0] === command);
}

// ------------------------------------------------------------------ prefs

type Letter = 'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g' | 'h' | 'i' | 'j' | 'k' | 'l' | 'm' | 'n' | 'o' | 'p' | 'q' | 'r' | 's' | 't' | 'u' | 'v' | 'w' | 'x' | 'y' | 'z';
export const LETTERS = 'abcdefghijklmnopqrstuvwxyz'.split('') as Letter[];
type HighlightColors = Record<`highlight_color_${Letter}`, string>;
type SearchUrls = Record<`search_url_${Letter}`, string>;
type ExecuteCommands = Record<`execute_command_${Letter}`, string>;

// Highlight types a-g get distinct colours; the rest repeat them.
const PALETTE = ['1.00 0.89 0.30', '0.56 0.93 0.56', '0.53 0.78 1.00', '1.00 0.60 0.80', '1.00 0.70 0.35', '0.78 0.62 1.00', '0.45 0.92 0.90'];
const HIGHLIGHT_DEFAULTS = Object.fromEntries(LETTERS.map((l, i) => [`highlight_color_${l}`, PALETTE[i % PALETTE.length]])) as HighlightColors;
const HIGHLIGHT_DOCS = Object.fromEntries(
	LETTERS.map((l) => [`highlight_color_${l}`, `Colour of highlight type ${l}: three numbers 0 to 1`]),
) as Record<keyof HighlightColors, string>;

// Web searches for external_search + letter: the selected text replaces %s (or is
// appended when there is no %s).
const SEARCH_DEFAULTS = Object.fromEntries(LETTERS.map((l) => [`search_url_${l}`, ''])) as SearchUrls;
SEARCH_DEFAULTS.search_url_s = 'https://scholar.google.com/scholar?q=%s';
SEARCH_DEFAULTS.search_url_g = 'https://www.google.com/search?q=%s';
SEARCH_DEFAULTS.search_url_w = 'https://en.wikipedia.org/w/index.php?search=%s';
const SEARCH_DOCS = Object.fromEntries(
	LETTERS.map((l) => [`search_url_${l}`, `Web search for external_search ${l}: an https URL, %s is the selected text`]),
) as Record<keyof SearchUrls, string>;
const EXECUTE_DEFAULTS = Object.fromEntries(LETTERS.map((l) => [`execute_command_${l}`, ''])) as ExecuteCommands;
const EXECUTE_DOCS = Object.fromEntries(
	LETTERS.map((l) => [`execute_command_${l}`, `Macro run by execute_predefined_command ${l} (a name from macros.js)`]),
) as Record<keyof ExecuteCommands, string>;

export interface Prefs extends HighlightColors, SearchUrls, ExecuteCommands {
	leader: string;
	which_key_enabled: boolean;
	which_key_delay: number;
	sequence_timeout: number;
	bitmap_cache_mb: number;
	page_separator_width: number;
	vertical_move_amount: number;
	horizontal_move_amount: number;
	move_screen_ratio: number;
	zoom_inc_factor: number;
	default_dark_mode: boolean;
	dark_mode_contrast: number;
	custom_background_color: string;
	custom_text_color: string;
	tile_on_zoom_out: boolean;
	grid_columns: number;
	should_show_status_bar: boolean;
	/** Selecting text with the mouse highlights it at once (toggle_select_highlight). */
	select_highlight: boolean;
	select_highlight_type: string;
}

export const DEFAULT_PREFS: Prefs = {
	leader: '<space>',
	which_key_enabled: true,
	which_key_delay: 300,
	sequence_timeout: 1000,
	bitmap_cache_mb: 512,
	page_separator_width: 8,
	vertical_move_amount: 1,
	horizontal_move_amount: 1,
	move_screen_ratio: 0.9,
	zoom_inc_factor: 1.2,
	default_dark_mode: false,
	dark_mode_contrast: 0.8,
	custom_background_color: '0.18 0.20 0.25',
	custom_text_color: '0.90 0.90 0.85',
	tile_on_zoom_out: true,
	grid_columns: 4,
	should_show_status_bar: true,
	select_highlight: false,
	select_highlight_type: 'a',
	...HIGHLIGHT_DEFAULTS,
	...SEARCH_DEFAULTS,
	...EXECUTE_DEFAULTS,
};

export const PREF_DOCS: Record<keyof Prefs, string> = {
	leader: 'Leader key, in key syntax (e.g. <space>, ",")',
	which_key_enabled: 'Show the key hint popup (1 or 0)',
	which_key_delay: 'Milliseconds before the key hint popup appears; 0 shows it at once',
	sequence_timeout: 'Milliseconds before an unfinished key sequence is dropped',
	bitmap_cache_mb: 'Memory budget for rendered pages, in MB',
	page_separator_width: 'Gap between pages, in pixels',
	vertical_move_amount: 'Lines per move_up / move_down (1 line = 72 pt / 2)',
	horizontal_move_amount: 'Lines per move_left / move_right',
	move_screen_ratio: 'Fraction of the screen moved by screen_up / screen_down',
	zoom_inc_factor: 'Zoom factor per zoom_in / zoom_out step',
	default_dark_mode: 'Start in dark mode (1 or 0)',
	dark_mode_contrast: 'Contrast in dark mode, 0 to 1',
	custom_background_color: 'Background colour for custom colour mode: three numbers 0 to 1',
	custom_text_color: 'Text colour for custom colour mode: three numbers 0 to 1',
	tile_on_zoom_out: 'Tile pages into a grid when zooming out until two fit side by side (1 or 0)',
	grid_columns: 'Columns when Leader g turns the grid on at a large zoom',
	should_show_status_bar: 'Show the status bar (1 or 0)',
	select_highlight: 'Highlight text as soon as it is selected with the mouse (1 or 0)',
	select_highlight_type: 'Highlight type (a-z) used by select_highlight',
	...HIGHLIGHT_DOCS,
	...SEARCH_DOCS,
	...EXECUTE_DOCS,
};

export function parsePrefsConfig(text: string): { prefs: Partial<Prefs>; issues: ConfigIssue[] } {
	const prefs: Partial<Prefs> = {};
	const issues: ConfigIssue[] = [];
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i].trim();
		if (!raw || raw.startsWith('#')) continue;
		const m = /^(\S+)\s+(.+)$/.exec(raw);
		if (!m) {
			issues.push({ line: i + 1, message: 'expected "<name> <value>"' });
			continue;
		}
		const [, name, value] = m;
		if (!(name in DEFAULT_PREFS)) {
			issues.push({ line: i + 1, message: `unknown preference: ${name}` });
			continue;
		}
		const key = name as keyof Prefs;
		const def = DEFAULT_PREFS[key];
		if (typeof def === 'boolean') {
			if (value !== '0' && value !== '1') {
				issues.push({ line: i + 1, message: `${name} must be 0 or 1` });
				continue;
			}
			(prefs as Record<string, unknown>)[key] = value === '1';
		} else if (typeof def === 'number') {
			const n = Number(value);
			if (!Number.isFinite(n)) {
				issues.push({ line: i + 1, message: `${name} must be a number` });
				continue;
			}
			(prefs as Record<string, unknown>)[key] = n;
		} else {
			if (key === 'select_highlight_type' && !/^[a-z]$/.test(value.trim())) {
				issues.push({ line: i + 1, message: `${name} must be a letter a-z` });
				continue;
			}
			if (key.startsWith('search_url_') && !/^https:\/\/\S+$/.test(value.trim())) {
				issues.push({ line: i + 1, message: `${name} must be an https:// URL` });
				continue;
			}
			if (key.startsWith('execute_command_') && !/^(macro_)?[a-z][a-z0-9_]*$/.test(value.trim())) {
				issues.push({ line: i + 1, message: `${name} must be a macro name` });
				continue;
			}
			if (key === 'leader') {
				try {
					if (parseKeys(value.trim()).length !== 1) throw new KeyParseError('leader must be one key');
				} catch (e) {
					issues.push({ line: i + 1, message: String(e instanceof Error ? e.message : e) });
					continue;
				}
			}
			(prefs as Record<string, unknown>)[key] = value.trim();
		}
	}
	return { prefs, issues };
}

export function defaultPrefsText(): string {
	return (Object.keys(DEFAULT_PREFS) as (keyof Prefs)[])
		.map((k) => {
			const v = DEFAULT_PREFS[k];
			const val = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
			// Unset ones are shown commented out (a value is required).
			return val ? `# ${PREF_DOCS[k]}\n${k} ${val}` : `# ${PREF_DOCS[k]}\n# ${k} (unset)`;
		})
		.join('\n\n');
}

/** Parse "r g b" (0..1) into a CSS-friendly triple. */
export function parseColor(s: string): [number, number, number] {
	const parts = s.trim().split(/\s+/).map(Number);
	if (parts.length !== 3 || parts.some((x) => !Number.isFinite(x))) return [1, 1, 1];
	return parts.map((x) => Math.max(0, Math.min(1, x))) as [number, number, number];
}
