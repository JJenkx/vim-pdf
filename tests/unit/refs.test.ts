import { describe, expect, it } from 'vitest';
import { findRefs, rankTargets, refAt, targetPatterns } from '../../src/lib/text/refs';
import { DocText } from '../../src/lib/text/doctext';

describe('reference detection', () => {
	it('finds citations, figures, tables, equations and sections', () => {
		const t = 'As shown in Figure 2 and Fig. 3a, see [12] and [3, 5]. Table 4 lists Eq. (7); by (9) and Section 3.1 we get it.';
		const refs = findRefs(t).map((r) => [r.kind, r.label, t.slice(r.start, r.end)]);
		expect(refs).toEqual([
			['figure', '2', 'Figure 2'],
			['figure', '3a', 'Fig. 3a'],
			['cite', '12', '[12]'],
			['cite', '3', '[3, 5]'],
			['table', '4', 'Table 4'],
			['equation', '7', 'Eq. (7)'],
			['equation', '9', '(9)'],
			['section', '3.1', 'Section 3.1'],
		]);
	});

	it('finds author-year citations but not dates', () => {
		const t = 'Following Smith et al. (2020) and (Jones, 2019). In 2021 we moved.';
		const refs = findRefs(t).map((r) => [r.kind, r.label]);
		expect(refs).toEqual([
			['authoryear', 'Smith 2020'],
			['authoryear', 'Jones 2019'],
		]);
	});

	it('finds the reference under a character', () => {
		const t = 'see reference [3] here';
		expect(refAt(t, t.indexOf('3'))?.label).toBe('3');
		expect(refAt(t, 0)).toBeNull();
	});
});

describe('reference targets', () => {
	const doc = new DocText(4);
	doc.set(0, 'Intro. As shown in Figure 2, see [3] and Smith et al. (2020). By (4) and Section 2.1.');
	doc.set(1, '2.1 Method\nWe write x = y (4)\nFigure 2: A zebra.');
	doc.set(2, 'More text citing [3] again and Figure 2 again.');
	doc.set(3, 'References\n[1] A. B. Something. 2001.\n[3] A. Author. A study. 2020.\nJ. Smith, K. Lee. Zebras. In Proc. 2020.');

	// As the app does it: the first pattern with matches other than the reference itself.
	const firstTarget = (text: string, at: number) => {
		const ref = refAt(text, at)!;
		for (const re of targetPatterns(ref)) {
			const hits = rankTargets(ref, 0, doc.search(re, { regex: true }));
			if (hits.length) return hits;
		}
		return [];
	};

	it('figure captions, bibliography entries, equations and headings', () => {
		const p0 = 'Intro. As shown in Figure 2, see [3] and Smith et al. (2020). By (4) and Section 2.1.';
		expect(firstTarget(p0, p0.indexOf('Figure 2')).map((h) => h.page)).toEqual([1]);
		// Bibliography entries first (last in the document), then other mentions.
		expect(firstTarget(p0, p0.indexOf('[3]')).map((h) => h.page)).toEqual([3]);
		expect(firstTarget(p0, p0.indexOf('Smith')).map((h) => h.page)).toEqual([3]);
		expect(firstTarget(p0, p0.indexOf('(4)')).map((h) => h.page)).toEqual([1]);
		expect(firstTarget(p0, p0.indexOf('Section')).map((h) => h.page)).toEqual([1]);
	});
});
