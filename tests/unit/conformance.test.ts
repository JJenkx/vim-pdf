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

	it('embeds highlights and bookmark notes in a copy, where the text is', async () => {
		const wasmPath = fileURLToPath(new URL('../../node_modules/mupdf/dist/mupdf-wasm.wasm', import.meta.url));
		const { mu } = await loadMupdf(wasmPath, await WebAssembly.compile(readFileSync(wasmPath)));
		const e = new MupdfEngine(mu);
		const buf = readFileSync(fx('paper.pdf'));
		expect(e.open(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).toEqual({ ok: true });
		// The rectangle of "zebra" on page 12, from the engine's own text boxes.
		const t = e.text(11);
		const i = t.text.indexOf('zebra');
		const box = (k: number) => Array.from(t.boxes.slice(k * 4, k * 4 + 4));
		const [x0, y0] = box(i);
		const [, , x1, y1] = box(i + 4);
		const bytes = e.embed({
			highlights: [{ page: 11, rects: [[x0, y0, x1, y1]], color: [1, 0.89, 0.3], text: 'zebra' }],
			bookmarks: [{ page: 2, y: 100, text: 'Read this' }],
		});
		e.close();

		const copy = mu.Document.openDocument(bytes, 'application/pdf').asPDF()!;
		const pdfPage = (i: number) => copy.loadPage(i) as InstanceType<typeof mu.PDFPage>;
		const hl = pdfPage(11).getAnnotations();
		expect(hl.map((a) => [a.getType(), a.getContents()])).toEqual([['Highlight', 'zebra']]);
		// The highlight covers the word: its rectangle contains the word's centre.
		const [ox, oy] = copy.loadPage(11).getBounds();
		const [rx0, ry0, rx1, ry1] = hl[0].getBounds();
		const cx = (x0 + x1) / 2 + ox;
		const cy = (y0 + y1) / 2 + oy;
		expect(cx > rx0 && cx < rx1 && cy > ry0 && cy < ry1).toBe(true);
		const notes = pdfPage(2).getAnnotations();
		expect(notes.map((a) => [a.getType(), a.getContents()])).toEqual([['Text', 'Read this']]);
		// The rest of the document is intact.
		expect(copy.countPages()).toBe(24);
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
