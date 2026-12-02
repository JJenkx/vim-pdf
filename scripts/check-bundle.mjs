// Privacy check of the built app (run after `vite build`, and in CI).
// - No network API in any built file, except the service worker's asset cache code
//   (Workbox) and the code that fetches MuPDF's own .wasm (connect-src 'self'): the mupdf
//   loader and the workers that compile it.
//   Those two are pinned to exact counts so any new use fails the build.
// - index.html carries the Content Security Policy and no inline scripts or styles.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const PATTERN = /\bfetch\(|XMLHttpRequest|new WebSocket|sendBeacon|EventSource|WebTransport|RTCPeerConnection|importScripts\(\s*['"`]https?:/g;

/** file-name regex -> exact expected token counts */
const ALLOWED = [
	{ file: /^workbox-[\w-]+\.js$/, why: 'service worker asset cache (Workbox)', expect: { 'fetch(': 5 } },
	{ file: /^sw\.js$/, why: 'service worker', expect: null },
	{ file: /^assets\/mupdf-[\w-]+\.js$/, why: 'mupdf loading its own .wasm', expect: { 'fetch(': 2, XMLHttpRequest: 2 } },
	// The workers compile MuPDF's .wasm themselves (once, shared): loadMupdf in mupdf-adapter.ts.
	{ file: /^assets\/(render|text)\.worker-[\w-]+\.js$/, why: 'compiling MuPDF’s own .wasm', expect: { 'fetch(': 1 } },
	// The macro sandbox names the network APIs it removes from the macros' worker.
	{
		file: /^assets\/macros-[\w-]+\.js$/,
		why: 'macro sandbox: the list of network APIs it removes',
		expect: { XMLHttpRequest: 1, EventSource: 1, WebTransport: 1, RTCPeerConnection: 1 },
	},
];

function walk(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...walk(p));
		else out.push(p);
	}
	return out;
}

const problems = [];
for (const path of walk(dist)) {
	const rel = relative(dist, path).replaceAll('\\', '/');
	if (!/\.(m?js|html)$/.test(rel)) continue;
	const text = readFileSync(path, 'utf8');
	const counts = {};
	for (const m of text.matchAll(PATTERN)) counts[m[0]] = (counts[m[0]] ?? 0) + 1;
	const found = Object.keys(counts).length > 0;
	const allow = ALLOWED.find((a) => a.file.test(rel));
	if (!found) continue;
	if (!allow) {
		problems.push(`${rel}: network API not allowed here: ${JSON.stringify(counts)}`);
	} else if (allow.expect && JSON.stringify(sortKeys(counts)) !== JSON.stringify(sortKeys(allow.expect))) {
		problems.push(`${rel} (${allow.why}): expected ${JSON.stringify(allow.expect)}, found ${JSON.stringify(counts)}. Review the change, then update scripts/check-bundle.mjs.`);
	}
}

const html = readFileSync(join(dist, 'index.html'), 'utf8');
const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1];
if (!csp) problems.push('index.html: Content-Security-Policy meta tag missing');
else {
	for (const d of ["default-src 'none'", "connect-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self'", "worker-src 'self' blob:"]) {
		if (!csp.includes(d)) problems.push(`index.html: CSP lacks ${d}`);
	}
	if (/unsafe-inline/.test(csp)) problems.push("index.html: CSP allows 'unsafe-inline'");
}
for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
	if (!/\bsrc=/.test(m[1]) || m[2].trim()) problems.push('index.html: inline <script> (blocked by the CSP)');
}
if (/<style\b|\sstyle="/.test(html)) problems.push('index.html: inline style (blocked by the CSP)');

function sortKeys(o) {
	return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
}

if (problems.length) {
	console.error('Bundle privacy check failed:\n  ' + problems.join('\n  '));
	process.exit(1);
}
console.log('Bundle privacy check passed: no network APIs outside the service worker and the mupdf .wasm loader; CSP present.');
