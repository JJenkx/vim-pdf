import { describe, expect, it } from 'vitest';
import { hasCapital, lowerSameLength, normalize, tokenize } from '../../src/lib/text/normalize';
import { DocText, firstAfter, SearchError } from '../../src/lib/text/doctext';

describe('normalize', () => {
	it('folds ligatures, collapses whitespace and maps back to the source', () => {
		const raw = 'The ﬁrst  line\nnext';
		const n = normalize(raw);
		expect(n.text).toBe('The first line next');
		// "fi" both come from the ligature at index 4.
		expect(n.map[4]).toBe(4);
		expect(n.map[5]).toBe(4);
		expect(raw[n.map[n.text.indexOf('next')]]).toBe('n');
	});

	it('joins words hyphenated across a line break but keeps real hyphens', () => {
		expect(normalize('hyphen-\nated text').text).toBe('hyphenated text');
		expect(normalize('well-known').text).toBe('well-known');
		expect(normalize('Smith-\nJones').text).toBe('Smith- Jones');
		expect(normalize('soft­hyphen').text).toBe('softhyphen');
	});

	it('keeps surrogate pairs together and lowercases without changing length', () => {
		const n = normalize('𝑥 = 1');
		expect(n.text).toBe('x = 1'); // NFKC folds mathematical italic x
		expect(lowerSameLength('İstanbul').length).toBe('İstanbul'.length);
	});

	it('smart case ignores regex escapes', () => {
		expect(hasCapital('abc', false)).toBe(false);
		expect(hasCapital('Abc', false)).toBe(true);
		expect(hasCapital('\\S+\\W', true)).toBe(false);
		expect(hasCapital('\\sFoo', true)).toBe(true);
	});

	it('tokenizes letters and digits', () => {
		expect(tokenize('the 2nd edition, x (1999)')).toEqual(['the', '2nd', 'edition', '1999']);
	});
});

describe('DocText search', () => {
	const doc = new DocText(3);
	doc.set(0, 'Introduction to sorting.\nSorting algorithms are old.');
	doc.set(1, 'Quick-\nsort is fast. Merge sort is stable.');
	doc.set(2, 'Heap sort uses a heap.');

	it('finds plain matches case-insensitively, in order, across hyphenation', () => {
		const hits = doc.search('sort');
		expect(hits.map((h) => h.page)).toEqual([0, 0, 1, 1, 2]);
		const q = doc.search('quicksort');
		expect(q).toHaveLength(1);
		expect(q[0]).toMatchObject({ page: 1, start: 0 });
	});

	it('is case-sensitive when the query has a capital', () => {
		expect(doc.search('Sort')).toHaveLength(1);
		expect(doc.search('Sort')[0].page).toBe(0);
	});

	it('maps hits back to the raw page text', () => {
		const raw = 'Heap sort uses a heap.';
		const [h] = doc.search('uses a');
		expect(raw.slice(h.start, h.end)).toBe('uses a');
	});

	it('supports regex, chapter ranges and reports bad patterns', () => {
		expect(doc.search('s\\w+t', { regex: true }).length).toBeGreaterThan(3);
		expect(doc.search('sort', { from: 1, to: 1 }).every((h) => h.page === 1)).toBe(true);
		expect(() => doc.search('(', { regex: true })).toThrow(SearchError);
		expect(doc.search('x*', { regex: true })).toEqual([]); // empty matches are skipped
	});

	it('starts from the first hit after the reading position, wrapping', () => {
		const hits = doc.search('sort');
		expect(firstAfter(hits, 1)).toBe(2);
		expect(firstAfter(hits, 2, 10)).toBe(0);
	});
});
