// Generates test PDFs into tests/fixtures/ (git-ignored; the real corpus stays out of
// the public repo). Plain PDF writing, plus mupdf (Node) for the encrypted copy.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const out = fileURLToPath(new URL('../tests/fixtures/', import.meta.url));
mkdirSync(out, { recursive: true });

/** Build a PDF: pages of text, an outline, an optional landscape page. */
// extra: { [pageIndex]: string[] } lines drawn near the top of a page.
// links: [{ page, rect: [x0, y0, x1, y1] (PDF coordinates), to?: pageIndex, uri? }]
function makePdf({ pages, title, chapters = [], landscapeAt = -1, paddingBytes = 0, extra = {}, links = [] }) {
	const objs = [];
	const add = (s) => {
		objs.push(s);
		return objs.length;
	};
	const catalog = add(null);
	const pagesObj = add(null);
	const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
	const info = add(`<< /Title (${title}) /Producer (vim-pdf fixtures) >>`);
	const pageIds = [];
	for (let i = 0; i < pages; i++) {
		const land = i === landscapeAt;
		const [w, h] = land ? [792, 612] : [612, 792];
		const chapter = chapters.find((c) => c.page === i);
		let text = `BT /F1 36 Tf 72 ${h - 100} Td (Page ${i + 1}) Tj ET\n`;
		if (chapter) text += `BT /F1 24 Tf 72 ${h - 150} Td (${chapter.title}) Tj ET\n`;
		for (let l = 0; l < 30; l++) {
			text += `BT /F1 11 Tf 72 ${h - 200 - l * 16} Td (Line ${l + 1} of page ${i + 1}. The quick brown fox jumps over the lazy dog.) Tj ET\n`;
		}
		(extra[i] ?? []).forEach((line, k) => {
			text += `BT /F1 11 Tf 300 ${h - 60 - k * 14} Td (${line}) Tj ET\n`;
		});
		// A coloured block so dark and custom modes are visible in screenshots.
		text += `0.2 0.5 0.8 rg 72 60 120 40 re f\n`;
		const stream = add(`<< /Length ${text.length} >>\nstream\n${text}endstream`);
		pageIds.push(add({ w, h, stream }));
	}
	pageIds.forEach((id, i) => {
		const { w, h, stream } = objs[id - 1];
		const annots = links
			.filter((l) => l.page === i)
			.map((l) => {
				const action = l.uri ? `/A << /S /URI /URI (${l.uri}) >>` : `/Dest [${pageIds[l.to]} 0 R /XYZ 0 ${l.y ?? 792} 0]`;
				return add(`<< /Type /Annot /Subtype /Link /Rect [${l.rect.join(' ')}] /Border [0 0 0] ${action} >>`);
			});
		const annotList = annots.length ? ` /Annots [${annots.map((a) => `${a} 0 R`).join(' ')}]` : '';
		objs[id - 1] =
			`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${w} ${h}] /Contents ${stream} 0 R /Resources << /Font << /F1 ${font} 0 R >> >>${annotList} >>`;
	});
	objs[pagesObj - 1] = `<< /Type /Pages /Kids [${pageIds.map((p) => `${p} 0 R`).join(' ')}] /Count ${pages} >>`;
	let outlines = '';
	if (chapters.length) {
		const root = add(null);
		const items = chapters.map(() => add(null));
		chapters.forEach((c, i) => {
			objs[items[i] - 1] =
				`<< /Title (${c.title}) /Parent ${root} 0 R /Dest [${pageIds[c.page]} 0 R /XYZ 0 792 0]` +
				(i > 0 ? ` /Prev ${items[i - 1]} 0 R` : '') +
				(i < items.length - 1 ? ` /Next ${items[i + 1]} 0 R` : '') +
				' >>';
		});
		objs[root - 1] = `<< /Type /Outlines /First ${items[0]} 0 R /Last ${items[items.length - 1]} 0 R /Count ${items.length} >>`;
		outlines = ` /Outlines ${root} 0 R /PageMode /UseOutlines`;
	}
	if (paddingBytes) {
		// Incompressible filler (an unreferenced stream) to reach a realistic file size.
		const bytes = new Uint8Array(paddingBytes);
		for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
		const filler = Buffer.from(bytes).toString('latin1');
		add(`<< /Length ${filler.length} >>\nstream\n${filler}\nendstream`);
	}
	objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R${outlines} >>`;

	let body = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
	const offsets = [];
	objs.forEach((o, i) => {
		offsets.push(Buffer.byteLength(body, 'latin1'));
		body += `${i + 1} 0 obj\n${o}\nendobj\n`;
	});
	const xref = Buffer.byteLength(body, 'latin1');
	body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
	for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`;
	body += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(body, 'latin1');
}

const paper = makePdf({
	pages: 24,
	title: 'Fixture Paper',
	landscapeAt: 7,
	chapters: [
		{ page: 0, title: 'Introduction' },
		{ page: 4, title: 'Background' },
		{ page: 9, title: 'Method' },
		{ page: 15, title: 'Results' },
		{ page: 21, title: 'Conclusion' },
	],
	// Distinct text for search, references for smart jump, links for hints.
	extra: {
		2: ['As shown in Figure 2, see reference [3].', 'Details at https://example.com/paper.', 'A long hyphen-', 'ated word.'],
		11: ['Figure 2: A zebra crossing.'],
		17: ['Zebra stripes, again.'],
		22: ['References', '[3] A. Author. A study of zebras. 2020.'],
	},
	links: [
		{ page: 2, rect: [300, 720, 395, 734], to: 11, y: 740 },
		{ page: 2, rect: [355, 706, 520, 720], uri: 'https://example.com/paper' },
	],
});
writeFileSync(out + 'paper.pdf', paper);

writeFileSync(out + 'second.pdf', makePdf({ pages: 6, title: 'Second Document', chapters: [{ page: 0, title: 'Only chapter' }] }));

const book = makePdf({
	pages: 1000,
	title: 'Fixture Textbook',
	chapters: Array.from({ length: 20 }, (_, i) => ({ page: i * 50, title: `Chapter ${i + 1}` })),
});
writeFileSync(out + 'book-1000.pdf', book);

writeFileSync(
	out + 'big-50mb.pdf',
	makePdf({ pages: 300, title: 'Fixture 50 MB', paddingBytes: 50 * 1024 * 1024, chapters: [{ page: 0, title: 'Start' }] }),
);

const mupdf = await import('mupdf');
const doc = mupdf.Document.openDocument(paper, 'application/pdf');
const enc = doc.asPDF().saveToBuffer('encrypt=aes-256,user-password=secret,owner-password=owner');
writeFileSync(out + 'locked.pdf', enc.asUint8Array());

writeFileSync(out + 'broken.pdf', Buffer.from('%PDF-1.7\nthis is not really a pdf\n'));
console.log('fixtures written to', out);
