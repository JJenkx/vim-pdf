// The only way the app opens a URL (the privacy rule): web and mail links only, only
// within a second of a keypress or click, and always in a new tab with no opener and
// no referrer, so the page opened learns nothing about this app or the document.

let lastAction = -Infinity;

/** Called on every keydown and mousedown. */
export function noteUserAction() {
	lastAction = performance.now();
}

// Every key and click counts, including those that panels (the command palette) handle
// and stop: seen first, in the capture phase.
if (typeof window !== 'undefined') {
	for (const t of ['keydown', 'mousedown', 'pointerdown']) window.addEventListener(t, noteUserAction, { capture: true, passive: true });
}

export type OpenResult = 'opened' | 'not-allowed' | 'no-action';

export function openUrl(url: string): OpenResult {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return 'not-allowed';
	}
	if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) return 'not-allowed';
	if (performance.now() - lastAction > 1000) return 'no-action';
	window.open(u.href, '_blank', 'noopener,noreferrer');
	return 'opened';
}
