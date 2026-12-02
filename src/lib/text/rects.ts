// Geometry over a page's text: character ranges to rectangles (one per line), and
// points to character indices, for selection, highlights and search matches.
import type { Rect } from '../viewer/layout';
import type { LinkInfo } from '../engine/types';

export interface PageChars {
	text: string;
	/** x0 y0 x1 y1 per UTF-16 unit, in unrotated page points. */
	boxes: Float32Array;
	/** The page's links (rectangles in unrotated page points). */
	links?: LinkInfo[];
}

const box = (c: PageChars, i: number): Rect => [c.boxes[i * 4], c.boxes[i * 4 + 1], c.boxes[i * 4 + 2], c.boxes[i * 4 + 3]];

/** One rectangle per line covering characters [start, end). Line breaks are skipped. */
export function rangeRects(c: PageChars, start: number, end: number): Rect[] {
	const out: Rect[] = [];
	let cur: Rect | null = null;
	const n = Math.min(end, c.text.length);
	for (let i = Math.max(0, start); i < n; i++) {
		if (c.text[i] === '\n') {
			if (cur) out.push(cur);
			cur = null;
			continue;
		}
		const b = box(c, i);
		if (!(b[2] > b[0]) && !(b[3] > b[1])) continue;
		if (cur) {
			const sameLine = b[1] < cur[3] && b[3] > cur[1] && b[0] >= cur[0] - 1;
			if (sameLine) {
				cur[0] = Math.min(cur[0], b[0]);
				cur[1] = Math.min(cur[1], b[1]);
				cur[2] = Math.max(cur[2], b[2]);
				cur[3] = Math.max(cur[3], b[3]);
				continue;
			}
			out.push(cur);
		}
		cur = [...b];
	}
	if (cur) out.push(cur);
	return out;
}

/**
 * The character nearest a point, as an insertion index (before or after the character,
 * by which half the point is in). Prefers characters on the same line.
 */
export function charAt(c: PageChars, x: number, y: number): number {
	let best = -1;
	let bestD = Infinity;
	for (let i = 0; i < c.text.length; i++) {
		if (c.text[i] === '\n') continue;
		const [x0, y0, x1, y1] = box(c, i);
		// Vertical distance dominates: a point between lines picks the nearer line.
		const dy = y < y0 ? y0 - y : y > y1 ? y - y1 : 0;
		const dx = x < x0 ? x0 - x : x > x1 ? x - x1 : 0;
		const d = dy * 1000 + dx;
		if (d < bestD) {
			bestD = d;
			best = i;
			if (d === 0) break;
		}
	}
	if (best < 0) return 0;
	const [x0, , x1] = box(c, best);
	return x > (x0 + x1) / 2 ? best + 1 : best;
}

/** Word boundaries around index i (letters, digits and a few joiners). */
export function wordAt(c: PageChars, i: number): [number, number] {
	const isWord = (ch: string | undefined) => !!ch && /[\p{L}\p{N}_'’-]/u.test(ch);
	let a = Math.min(i, c.text.length - 1);
	if (!isWord(c.text[a]) && isWord(c.text[a - 1])) a--;
	if (!isWord(c.text[a])) return [i, i];
	let b = a;
	while (a > 0 && isWord(c.text[a - 1])) a--;
	while (b < c.text.length && isWord(c.text[b])) b++;
	return [a, b];
}

/** The text of a range with line breaks turned into spaces, hyphenation kept as extracted. */
export function rangeText(c: PageChars, start: number, end: number): string {
	return c.text
		.slice(start, end)
		.replace(/-\n(?=\p{Ll})/gu, '')
		.replace(/\s*\n\s*/g, ' ')
		.trim();
}
