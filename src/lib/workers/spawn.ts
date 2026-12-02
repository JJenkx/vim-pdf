/**
 * Starts a module worker from a blob: URL whose only line imports the real worker
 * script from this origin. A blob worker inherits the page's Content Security
 * Policy, so the no-network rule applies inside it even on hosts (GitHub Pages)
 * that can't send CSP headers. The imported script keeps its real URL, so its
 * relative imports still resolve.
 */
export function spawnWorker(scriptUrl: string, name: string): Worker {
	const abs = new URL(scriptUrl, document.baseURI).href;
	const code = `import ${JSON.stringify(abs)};\n`;
	const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
	const w = new Worker(blobUrl, { type: 'module', name });
	// The worker has fetched the URL by the time it reports in; revoke later to be safe.
	setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
	return w;
}
