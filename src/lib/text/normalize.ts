// Text normalization for search. Matches are found in normalized text and mapped back
// to the original characters, so highlights cover exactly what was matched.
//
//  - Unicode compatibility forms are folded (NFKC: the ligature ﬁ becomes fi, full-width
//    letters become ASCII).
//  - Runs of whitespace, line breaks included, become one space.
//  - A word hyphenated across a line break is joined ("hyphen-\nated" -> "hyphenated").
//  - Soft hyphens are dropped.
// Case is kept in `text`; `lower` is the same text lowercased, character for character.

export interface Normalized {
	text: string;
	lower: string;
	/** For each UTF-16 unit of `text`, the index of the source character it came from. */
	map: Uint32Array;
}

const HYPHENS = new Set(['-', '‐', '‑']);
// ASCII fast paths: most text is ASCII, and a regex test per character is slow.
const isSpace = (c: string) => {
	const k = c.charCodeAt(0);
	return k < 128 ? k === 32 || (k >= 9 && k <= 13) : /\s/.test(c);
};
const isLetter = (c: string) => {
	const k = c.charCodeAt(0);
	return k < 128 ? (k >= 65 && k <= 90) || (k >= 97 && k <= 122) : /\p{L}/u.test(c);
};
const isLowerLetter = (c: string) => {
	const k = c.charCodeAt(0);
	return k < 128 ? k >= 97 && k <= 122 : /\p{Ll}/u.test(c);
};

export function normalize(raw: string): Normalized {
	const out: string[] = [];
	const map: number[] = [];
	let lastSpace = true; // no leading space
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		// Keep surrogate pairs together.
		const ch = code >= 0xd800 && code <= 0xdbff && i + 1 < raw.length ? raw.slice(i, i + 2) : raw[i];
		const start = i;
		if (ch.length === 2) i++;
		if (ch === '­') continue;
		if (HYPHENS.has(ch) && i > 0 && isLetter(raw[i - 1])) {
			// Hyphen at a line end, followed by a lowercase letter on the next line: join.
			let j = i + 1;
			let sawBreak = false;
			while (j < raw.length && isSpace(raw[j])) {
				if (raw[j] === '\n') sawBreak = true;
				j++;
			}
			if (sawBreak && j < raw.length && isLowerLetter(raw[j])) {
				i = j - 1;
				continue;
			}
		}
		if (isSpace(ch)) {
			if (!lastSpace) {
				out.push(' ');
				map.push(start);
				lastSpace = true;
			}
			continue;
		}
		const n = code < 128 ? ch : ch.normalize('NFKC');
		for (let k = 0; k < n.length; k++) {
			out.push(n[k]);
			map.push(start);
		}
		lastSpace = false;
	}
	if (out.length && out[out.length - 1] === ' ') {
		out.pop();
		map.pop();
	}
	const text = out.join('');
	return { text, lower: lowerSameLength(text), map: Uint32Array.from(map) };
}

/** Lowercase without changing the length (the rare characters that would grow stay as they are). */
export function lowerSameLength(s: string): string {
	const l = s.toLowerCase();
	if (l.length === s.length) return l;
	let out = '';
	for (const ch of s) {
		const c = ch.toLowerCase();
		out += c.length === ch.length ? c : ch;
	}
	return out;
}

/** Smart case: a query with a capital letter (outside regex escapes like \S) matches case. */
export function hasCapital(query: string, regex: boolean): boolean {
	const q = regex ? query.replace(/\\./g, '') : query;
	return /\p{Lu}/u.test(q);
}

/** Words for the library index: letters and digits, lowercased, 2 to 40 characters. */
export function tokenize(lower: string): string[] {
	const out: string[] = [];
	for (const m of lower.matchAll(/[\p{L}\p{N}]+/gu)) {
		const w = m[0];
		if (w.length >= 2 && w.length <= 40) out.push(w);
	}
	return out;
}

/** The query side of normalization: same folding, no line structure. */
export function normalizeQuery(q: string): string {
	return normalize(q).text;
}
