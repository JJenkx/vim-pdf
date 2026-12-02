// Smart jump: references in the text (citations, figures, tables, equations, sections)
// and the regular expressions that find what they point to. The document's text is
// searched in the text worker, so a lookup is one regex pass over a few MB.

export type RefKind = 'cite' | 'authoryear' | 'figure' | 'table' | 'equation' | 'section';

export interface Ref {
	kind: RefKind;
	/** The number or name pointed to: "12", "2", "3.1", "Smith 2020". */
	label: string;
	/** Range in the page's raw text. */
	start: number;
	end: number;
}

const PATTERNS: { kind: RefKind; re: RegExp }[] = [
	// [12], [3, 5], [7-9]: the first number is the one followed.
	{ kind: 'cite', re: /\[(\d{1,4})(?:\s*[,;–-]\s*\d{1,4})*\]/g },
	{ kind: 'figure', re: /\b(?:Figure|Fig\.)\s*(\d+(?:\.\d+)?[a-z]?)/g },
	{ kind: 'table', re: /\bTable\s+(\d+(?:\.\d+)?)/g },
	{ kind: 'equation', re: /\b(?:Equation|Eq\.|Eqn\.)\s*\(?(\d+(?:\.\d+)?)\)?/g },
	{ kind: 'section', re: /(?:\bSection|\bSec\.|§)\s*(\d+(?:\.\d+)*)/g },
	// Smith (2020), Smith et al. (2020), (Smith, 2020), Smith and Jones, 2020
	{
		kind: 'authoryear',
		re: /\b(\p{Lu}[\p{L}'’-]+)(?:\s+(?:et\s+al\.?|and\s+\p{Lu}[\p{L}'’-]+|&\s+\p{Lu}[\p{L}'’-]+))?,?\s*\(?((?:1[89]|20)\d\d[a-z]?)\)?/gu,
	},
];

// A bare "(4)" is an equation reference only when nothing else claims it.
const BARE_EQUATION = /\((\d{1,3})\)/g;

/** Every reference on a page, in text order (overlaps resolved by the earlier pattern). */
export function findRefs(text: string): Ref[] {
	const out: Ref[] = [];
	const taken = (s: number, e: number) => out.some((r) => s < r.end && e > r.start);
	for (const { kind, re } of PATTERNS) {
		re.lastIndex = 0;
		for (const m of text.matchAll(re)) {
			const s = m.index;
			const e = s + m[0].length;
			if (taken(s, e)) continue;
			const label = kind === 'authoryear' ? `${m[1]} ${m[2]}` : m[1];
			// Author-year needs a plausible surname: skip sentence starts like "In 2020".
			if (kind === 'authoryear' && /^(In|On|At|By|Since|From|To|Until|During|Before|After|Of|For|The|And|Fall|Spring|Summer|Winter|January|February|March|April|May|June|July|August|September|October|November|December|Page|Line)$/.test(m[1]))
				continue;
			out.push({ kind, label, start: s, end: e });
		}
	}
	for (const m of text.matchAll(BARE_EQUATION)) {
		const s = m.index;
		const e = s + m[0].length;
		if (!taken(s, e)) out.push({ kind: 'equation', label: m[1], start: s, end: e });
	}
	return out.sort((a, b) => a.start - b.start);
}

/** The reference covering a character index (or touching it), if any. */
export function refAt(text: string, index: number): Ref | null {
	return findRefs(text).find((r) => index >= r.start && index <= r.end) ?? null;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Regular expressions (over the document's normalized text) that find a reference's
 * target, best first. Each is tried in turn; the first with matches elsewhere wins.
 */
export function targetPatterns(ref: Ref): string[] {
	const n = esc(ref.label);
	switch (ref.kind) {
		case 'cite':
			// The bibliography entry: "[12] Author ..." (all occurrences; the caller prefers the
			// ones in the references section).
			return [`\\[${n}\\](?=\\s*\\p{Lu})`, `\\[${n}\\]`];
		case 'figure':
			// The caption: "Figure 2:" / "Fig. 2." before any other mention.
			return [`\\b(?:Figure|Fig\\.)\\s*${n}\\s*[:.|]`, `\\b(?:Figure|Fig\\.)\\s*${n}\\b`];
		case 'table':
			return [`\\bTable\\s+${n}\\s*[:.|]`, `\\bTable\\s+${n}\\b`];
		case 'equation':
			return [`\\(${n}\\)`];
		case 'section':
			// The heading: "3.1 Title" (a capital after the number).
			// (A lookbehind, so the match starts at the number, not at the space before it.)
			return [`(?<![\\p{L}\\p{N}.])${n}\\.?\\s+(?=\\p{Lu})`, `\\b(?:Section|Sec\\.)\\s*${n}\\b`];
		case 'authoryear': {
			const [name, year] = ref.label.split(' ');
			// A bibliography entry naming the author with the year soon after.
			return [`\\b${esc(name)}\\b[^\\n]{0,240}?\\b${esc(year)}\\b`];
		}
	}
}

/** Which matches to prefer for a kind: the bibliography (last) or the first mention. */
export function preferLast(kind: RefKind): boolean {
	return kind === 'cite' || kind === 'authoryear';
}

/** Short description for the status bar and the overview title. */
export function describeRef(ref: Ref): string {
	switch (ref.kind) {
		case 'cite':
			return `reference [${ref.label}]`;
		case 'authoryear':
			return `reference ${ref.label.replace(' ', ', ')}`;
		case 'figure':
			return `Figure ${ref.label}`;
		case 'table':
			return `Table ${ref.label}`;
		case 'equation':
			return `equation (${ref.label})`;
		case 'section':
			return `section ${ref.label}`;
	}
}

/**
 * Candidate targets, best first: the reference itself is left out; bibliography kinds
 * prefer the last matches (the references section), the rest the first mention.
 */
export function rankTargets<H extends { page: number; start: number; end: number }>(ref: Ref, source: number, hits: H[]): H[] {
	const own = (h: H) => h.page === source && h.start < ref.end && h.end > ref.start;
	const rest = hits.filter((h) => !own(h));
	return preferLast(ref.kind) ? rest.reverse() : rest;
}
