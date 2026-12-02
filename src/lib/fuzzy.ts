// Small fuzzy matcher for the pickers: subsequence match with bonuses for word starts
// and consecutive characters. Allocation-free per item, so filtering 5,000 entries
// fits in a frame.

export function fuzzyScore(query: string, text: string): number {
	if (!query) return 0;
	const q = query.toLowerCase();
	const t = text.toLowerCase();
	let score = 0;
	let ti = 0;
	let prev = -2;
	for (let qi = 0; qi < q.length; qi++) {
		const c = q.charCodeAt(qi);
		if (c === 32) continue; // spaces in the query are separators
		let found = -1;
		for (; ti < t.length; ti++) {
			if (t.charCodeAt(ti) === c) {
				found = ti;
				break;
			}
		}
		if (found < 0) return -1;
		const start = found === 0 || /[\s_\-./:()]/.test(t[found - 1]);
		score += 1 + (start ? 8 : 0) + (found === prev + 1 ? 5 : 0);
		prev = found;
		ti = found + 1;
	}
	// Prefer shorter texts and earlier first matches.
	return score - t.length * 0.01;
}

export function fuzzyFilter<T>(items: readonly T[], query: string, text: (t: T) => string, limit = 200): T[] {
	if (!query.trim()) return items.slice(0, limit);
	const scored: { item: T; s: number; i: number }[] = [];
	for (let i = 0; i < items.length; i++) {
		const s = fuzzyScore(query, text(items[i]));
		if (s >= 0) scored.push({ item: items[i], s, i });
	}
	scored.sort((a, b) => b.s - a.s || a.i - b.i);
	return scored.slice(0, limit).map((x) => x.item);
}
