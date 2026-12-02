// Engine conformance: render and read the fixture corpus through the adapter and
// compare with stored known-good outputs. Any engine adapter must pass this, and it
// catches regressions when MuPDF is upgraded. Regenerate with UPDATE_GOLDEN=1
// (after reviewing the change). Needs `npm run fixtures`.
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadMupdf, MupdfEngine } from '../../src/lib/engine/mupdf-adapter';
import type { RenderRequest } from '../../src/lib/engine/types';

const fx = (n: string) => fileURLToPath(new URL(`../fixtures/${n}`, import.meta.url));
const goldenPath = fileURLToPath(new URL('../conformance/golden.json', import.meta.url));

interface Case {
	file: string;
	password?: string;
	renders: RenderRequest[];
}

const CASES: Case[] = [
	{
		file: 'paper.pdf',
		renders: [
			{ page: 0, scale: 1, rotation: 0 },
			{ page: 7, scale: 0.5, rotation: 0 }, // landscape page
			{ page: 3, scale: 0.75, rotation: 90 },
			{ page: 3, scale: 0.75, rotation: 270 },
			{ page: 4, scale: 2, rotation: 0, tile: { x: 512, y: 512, w: 512, h: 512 } },
			{ page: 4, scale: 2, rotation: 180, tile: { x: 1024, y: 1024, w: 512, h: 512 } },
		],
	},
	{ file: 'book-1000.pdf', renders: [{ page: 999, scale: 0.2, rotation: 0 }] },
	{ file: 'locked.pdf', password: 'secret', renders: [{ page: 0, scale: 0.5, rotation: 0 }] },
];

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex').slice(0, 32);

describe.skipIf(!existsSync(fx('paper.pdf')))('engine conformance', () => {
	it('matches the known-good outputs', async () => {
		const wasmPath = fileURLToPath(new URL('../../node_modules/mupdf/dist/mupdf-wasm.wasm', import.meta.url));
		const { mu } = await loadMupdf(wasmPath, await WebAssembly.compile(readFileSync(wasmPath)));
		const actual: Record<string, unknown> = {};
		for (const c of CASES) {
			const e = new MupdfEngine(mu);
			const buf = readFileSync(fx(c.file));
			const r = e.open(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, c.password);
			expect(r).toEqual({ ok: true });
			const info = e.info();
			actual[c.file] = {
				pageCount: info.pageCount,
				broken: info.broken,
				title: info.title,
				sizes: sha(JSON.stringify(info.sizes)),
				firstSize: info.sizes[0],
				outline: info.outline.slice(0, 25),
				renders: c.renders.map((req) => {
					const img = e.render(req);
					return { req, width: img.width, height: img.height, pixels: sha(new Uint8Array(img.pixels.buffer, img.pixels.byteOffset, img.pixels.byteLength)) };
				}),
				links: e.links(0),
				text: [0, Math.min(7, info.pageCount - 1)].map((p) => {
					const t = e.text(p);
					return {
						page: p,
						length: t.text.length,
						start: t.text.slice(0, 60),
						text: sha(t.text),
						boxes: sha(new Uint8Array(t.boxes.buffer, t.boxes.byteOffset, t.boxes.byteLength)),
					};
				}),
			};
			e.close();
		}
		if (process.env.UPDATE_GOLDEN || !existsSync(goldenPath)) {
			writeFileSync(goldenPath, JSON.stringify(actual, null, '\t') + '\n');
		}
		expect(actual).toEqual(JSON.parse(readFileSync(goldenPath, 'utf8')));
	});

	it('refuses a wrong password and a damaged file', async () => {
		const wasmPath = fileURLToPath(new URL('../../node_modules/mupdf/dist/mupdf-wasm.wasm', import.meta.url));
		const { mu } = await loadMupdf(wasmPath, await WebAssembly.compile(readFileSync(wasmPath)));
		const e = new MupdfEngine(mu);
		const locked = readFileSync(fx('locked.pdf'));
		expect(e.open(locked.buffer.slice(locked.byteOffset, locked.byteOffset + locked.byteLength) as ArrayBuffer, 'nope')).toEqual({ ok: false, reason: 'password' });
		const broken = readFileSync(fx('broken.pdf'));
		const r = e.open(broken.buffer.slice(broken.byteOffset, broken.byteOffset + broken.byteLength) as ArrayBuffer);
		expect(r.ok).toBe(false);
	});
});
