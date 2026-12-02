// Runs the app's MuPDF adapter over a random sample of real PDFs:
// open, page sizes + outline, render first/middle/last page, list links.
//   CORPUS=/path/to/pdfs [CORPUS_SAMPLE=200] [CORPUS_MAX_MB=64] npx vitest run tests/corpus
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMupdf, MupdfEngine } from '../../src/lib/engine/mupdf-adapter';

const root = process.env.CORPUS ?? '';
const sample = Number(process.env.CORPUS_SAMPLE ?? 200);
const maxBytes = Number(process.env.CORPUS_MAX_MB ?? 64) * 1024 * 1024;

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		const st = statSync(p);
		if (st.isDirectory()) walk(p, out);
		else if (/\.pdf$/i.test(name) && st.size > 0 && st.size <= maxBytes) out.push(p);
	}
	return out;
}

// Deterministic shuffle so a failure can be reproduced (CORPUS_SEED).
function shuffle<T>(xs: T[], seed: number): T[] {
	let s = seed >>> 0;
	const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
	for (let i = xs.length - 1; i > 0; i--) {
		const j = Math.floor(rnd() * (i + 1));
		[xs[i], xs[j]] = [xs[j], xs[i]];
	}
	return xs;
}

describe.skipIf(!root)('real-world corpus', () => {
	it(`opens and renders a sample of ${sample} PDFs`, { timeout: 30 * 60_000 }, async () => {
		const wasm = fileURLToPath(new URL('../../node_modules/mupdf/dist/mupdf-wasm.wasm', import.meta.url));
		const wasmPath = wasm;
		const { mu } = await loadMupdf(wasmPath, await WebAssembly.compile(readFileSync(wasmPath)));
		const files = shuffle(walk(root), Number(process.env.CORPUS_SEED ?? 1)).slice(0, sample);
		const failures: string[] = [];
		const passwords: string[] = [];
		const partial: string[] = [];
		let pages = 0;
		let slowest = { ms: 0, file: '' };
		const t0 = performance.now();
		for (const f of files) {
			const t = performance.now();
			const engine = new MupdfEngine(mu);
			try {
				const buf = readFileSync(f);
				const r = engine.open(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
				if (!r.ok) {
					if (r.reason === 'password') passwords.push(f);
					else failures.push(`${f}: open failed: ${r.message}`);
					continue;
				}
				const info = engine.info();
				if (!info.pageCount) throw new Error('no pages');
				if (info.broken.length === info.pageCount) throw new Error('no readable pages');
				if (info.broken.length) partial.push(`${f}: ${info.broken.length} unreadable page(s)`);
				for (const s of info.sizes) if (!(s.w > 0 && s.h > 0)) throw new Error(`bad page size ${JSON.stringify(s)}`);
				for (const o of info.outline) if (o.page >= info.pageCount) throw new Error(`outline target ${o.page} out of range`);
				for (const p of new Set([0, info.pageCount >> 1, info.pageCount - 1])) {
					const scale = 0.5;
					const img = engine.render({ page: p, scale, rotation: 0 });
					if (img.pixels.length !== img.width * img.height * 4) throw new Error('bad pixel buffer');
					engine.links(p);
				}
				pages += info.pageCount;
			} catch (e) {
				failures.push(`${f}: ${String(e)}`);
			} finally {
				engine.close();
				const ms = performance.now() - t;
				if (ms > slowest.ms) slowest = { ms, file: f };
			}
		}
		console.log(
			`corpus: ${files.length} files, ${pages} pages, ${failures.length} failures, ${passwords.length} password-protected, ${partial.length} with unreadable pages, ` +
				`${((performance.now() - t0) / 1000).toFixed(1)} s total, slowest ${slowest.ms.toFixed(0)} ms (${slowest.file})`,
		);
		for (const f of failures) console.log('  FAIL', f);
		for (const f of passwords) console.log('  PASSWORD', f);
		for (const f of partial) console.log('  PARTIAL', f);
		expect(failures).toEqual([]);
	});
});
