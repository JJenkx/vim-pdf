// Sioyek key notation <-> canonical key tokens.
//
// A token is a string. Printable characters are matched by the typed character
// (event.key), so bindings follow the keyboard layout and Shift is folded into the
// character: "K", "+", "$". With Ctrl/Alt/Meta the token is "C-K", "A-x".
// Named keys keep Shift as a modifier: "space", "S-space", "C-home", "f9".
// "leader" is the leader key (Space by default).

export type KeyToken = string;

const NAMED: Record<string, string> = {
	' ': 'space',
	Spacebar: 'space',
	ArrowUp: 'up',
	ArrowDown: 'down',
	ArrowLeft: 'left',
	ArrowRight: 'right',
	PageUp: 'pageup',
	PageDown: 'pagedown',
	Home: 'home',
	End: 'end',
	Backspace: 'backspace',
	Delete: 'delete',
	Insert: 'insert',
	Tab: 'tab',
	Enter: 'return',
	Escape: 'esc',
};

/** Names accepted inside <...> in config files, mapped to canonical names. */
const NAME_ALIASES: Record<string, string> = {
	space: 'space',
	up: 'up',
	down: 'down',
	left: 'left',
	right: 'right',
	pageup: 'pageup',
	pagedown: 'pagedown',
	home: 'home',
	end: 'end',
	backspace: 'backspace',
	bs: 'backspace',
	delete: 'delete',
	del: 'delete',
	insert: 'insert',
	tab: 'tab',
	return: 'return',
	enter: 'return',
	cr: 'return',
	esc: 'esc',
	escape: 'esc',
	leader: 'leader',
};

const MODIFIER_KEYS = new Set([
	'Shift',
	'Control',
	'Alt',
	'Meta',
	'CapsLock',
	'NumLock',
	'ScrollLock',
	'Dead',
	'AltGraph',
	'OS',
	'Hyper',
	'Super',
	'Fn',
	'Unidentified',
	'Process',
]);

function build(mods: { C?: boolean; A?: boolean; M?: boolean; S?: boolean }, key: string): KeyToken {
	let p = '';
	if (mods.C) p += 'C-';
	if (mods.A) p += 'A-';
	if (mods.M) p += 'M-';
	if (mods.S) p += 'S-';
	return p + key;
}

function isNamed(key: string) {
	return key.length > 1;
}

/** Turn a keydown event into a token, or null for bare modifier presses. */
export function tokenFromEvent(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'>): KeyToken | null {
	if (MODIFIER_KEYS.has(e.key)) return null;
	let key = NAMED[e.key];
	if (!key) {
		if (/^F\d{1,2}$/.test(e.key)) key = e.key.toLowerCase();
		else if (e.key.length === 1) key = e.key;
		else return null;
	}
	const named = isNamed(key);
	// AltGr on some layouts reports Ctrl+Alt; the typed character is what counts.
	const altGr = e.ctrlKey && e.altKey && !named && !/[a-zA-Z]/.test(key);
	return build(
		{
			C: e.ctrlKey && !altGr,
			A: e.altKey && !altGr,
			M: e.metaKey,
			S: named && e.shiftKey,
		},
		// Ctrl+letter reports the letter; with Shift it is already uppercase.
		key,
	);
}

export class KeyParseError extends Error {}

/** Parse a Sioyek key string ("gg", "<C-<home>>", "<C-S-o>", "c<C-f>", "<leader>b"). */
export function parseKeys(s: string): KeyToken[] {
	const out: KeyToken[] = [];
	let i = 0;
	while (i < s.length) {
		const ch = s[i];
		if (ch === '<' && s.length - i > 2) {
			const end = matchAngle(s, i);
			if (end < 0) throw new KeyParseError(`unclosed "<" in "${s}"`);
			out.push(parseAngle(s.slice(i + 1, end), s));
			i = end + 1;
		} else {
			out.push(ch);
			i++;
		}
	}
	return out;
}

function matchAngle(s: string, start: number): number {
	let depth = 0;
	for (let i = start; i < s.length; i++) {
		if (s[i] === '<') depth++;
		else if (s[i] === '>') {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function parseAngle(inner: string, whole: string): KeyToken {
	const mods: { C?: boolean; A?: boolean; M?: boolean; S?: boolean } = {};
	let rest = inner;
	for (;;) {
		const m = /^([CAMS])-(?=.)/.exec(rest);
		if (!m) break;
		mods[m[1] as 'C' | 'A' | 'M' | 'S'] = true;
		rest = rest.slice(2);
	}
	if (rest.startsWith('<') && rest.endsWith('>')) rest = rest.slice(1, -1);
	let key: string;
	if (rest.length === 1) {
		key = rest;
		// Shift is folded into the character: <C-S-o> is typed as Ctrl + "O".
		if (mods.S) {
			key = key.toUpperCase();
			mods.S = false;
		}
	} else {
		const lower = rest.toLowerCase();
		if (/^f\d{1,2}$/.test(lower)) key = lower;
		else if (NAME_ALIASES[lower]) key = NAME_ALIASES[lower];
		else throw new KeyParseError(`unknown key "<${inner}>" in "${whole}"`);
	}
	return build(mods, key);
}

/** Display form for the key hint popup and palette. */
export function formatToken(t: KeyToken, leaderLabel = 'Space'): string {
	if (t === 'leader') return leaderLabel;
	if (t.length === 1) return t;
	const m = /^((?:[CAMS]-)*)(.+)$/.exec(t)!;
	const mods = m[1];
	const key = m[2];
	const name = key.length === 1 ? key : key[0].toUpperCase() + key.slice(1);
	return mods ? `<${mods}${name}>` : name.length === 1 ? name : `<${name}>`;
}

export function formatKeys(ts: KeyToken[], leaderLabel = 'Space'): string {
	return ts.map((t) => formatToken(t, leaderLabel)).join(' ');
}
