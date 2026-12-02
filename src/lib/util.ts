// Small helpers for throwaway collections (kept out of the .svelte.ts modules, where a
// Map or Set would look like reactive state to the linter).

/** Distinct values, in first-seen order. */
/** A date (and time) in the user's locale. */
export function fmtDate(ms: number, time = false): string {
	const d = new Date(ms);
	return time ? d.toLocaleString() : d.toLocaleDateString();
}

export function unique<T>(xs: Iterable<T>): T[] {
	return [...new Set(xs)];
}

/** A lookup from document hash to its display title. */
export function titleLookup(docs: { hash: string; title: string; fileName: string }[]): (hash: string) => string | undefined {
	const m = new Map(docs.map((d) => [d.hash, d.title || d.fileName]));
	return (h) => m.get(h);
}
