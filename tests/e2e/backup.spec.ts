// Phase 5: backups (export, import, merge), annotated PDF copies, macros, links out
// and entering a password later.
import { expect, test, type Page } from './fixtures';
import type { Browser } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const status = (page: Page) => page.getByTestId('page');
const message = (page: Page) => page.locator('footer.status .message');

// WebKit (when enabled) needs the persistent-profile fixture; these tests open fresh
// contexts of their own.
test.skip(({ browserName }) => browserName === 'webkit', 'uses extra browser contexts');

/** Firefox and Safari have no save picker; in Chromium remove it to test the download path. */
const noSavePicker = () => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });

async function start(page: Page) {
	await page.goto('./');
	await expect(page.getByRole('heading', { name: 'Vim PDF' })).toBeVisible();
	// Keys work once the bindings are loaded (the heading shows before that).
	await page.waitForFunction(() => performance.getEntriesByName('vimpdf:interactive').length > 0);
}

async function openPaper(page: Page) {
	await page.locator('input.file-input').setInputFiles(fixture('paper.pdf'));
	await expect(status(page)).toHaveText(/\/ 24$/);
}

/** Client coordinates of text on a page (zero-based page index). */
async function textAt(page: Page, pageIndex: number, needle: string) {
	return page.evaluate(
		async ([p, n]) => {
			const app = (window as any).vimPdf;
			const c = await app.chars.get(p);
			const i = c.text.indexOf(n);
			if (i < 0) throw new Error(`"${n}" not on page ${p + 1}`);
			const box = (k: number) => Array.from(c.boxes.slice(k * 4, k * 4 + 4));
			const a = app.viewer.clientRect(p, box(i));
			const b = app.viewer.clientRect(p, box(i + n.length - 1));
			return { x0: a.left + 1, x1: b.right - 1, y: (a.top + a.bottom) / 2, mid: (a.left + b.right) / 2 };
		},
		[pageIndex, needle] as const,
	);
}

async function select(page: Page, pageIndex: number, needle: string) {
	const r = await textAt(page, pageIndex, needle);
	await page.mouse.move(r.x0, r.y);
	await page.mouse.down();
	await page.mouse.move(r.mid, r.y, { steps: 3 });
	await page.mouse.move(r.x1, r.y, { steps: 3 });
	await page.mouse.up();
	await expect.poll(() => page.evaluate(() => (window as any).vimPdf.selection.text)).toBe(needle);
}

/** A highlight (type b) on page 1 and a bookmark on page 5. */
async function annotate(page: Page) {
	await select(page, 0, 'quick brown fox');
	await page.keyboard.press('h');
	await page.keyboard.press('b');
	await expect(page.locator('.vp-marks .m-hl')).toHaveCount(1);
	await page.evaluate(() => (window as any).vimPdf.viewer.gotoPage(4));
	await expect(status(page)).toHaveText('5 / 24');
	await page.keyboard.press('b');
	await page.keyboard.type('Background starts');
	await page.keyboard.press('Enter');
	await expect(message(page)).toHaveText('Bookmarked: Background starts');
}

/** Run a command from the palette. */
async function command(page: Page, name: string) {
	await page.keyboard.press(':');
	await page.keyboard.type(name);
	await expect(page.getByRole('option').first()).toContainText(name);
	await page.keyboard.press('Enter');
}

/** A second, empty browser profile ("the other machine"). */
async function otherMachine(browser: Browser) {
	const ctx = await browser.newContext();
	const page = await ctx.newPage();
	await start(page);
	return { ctx, page };
}

async function importFiles(page: Page, files: string[]) {
	const chooser = page.waitForEvent('filechooser');
	await page.keyboard.press(' ');
	await page.keyboard.press('i');
	await (await chooser).setFiles(files);
}

test('export without the PDFs, import on another machine, then open the PDF there', async ({ page, browser }, info) => {
	await page.addInitScript(noSavePicker);
	await start(page);
	await openPaper(page);
	await annotate(page);

	await page.keyboard.press(' ');
	await page.keyboard.press('e');
	await expect(page.getByTestId('picker-note')).toHaveText('Never exported from this browser');
	const dl = page.waitForEvent('download');
	await page.keyboard.press('Enter'); // the first choice: without the PDFs
	const file = await dl;
	expect(file.suggestedFilename()).toMatch(/^vim-pdf-backup-\d{4}-\d\d-\d\d\.vimpdf$/);
	const saved = info.outputPath('data.vimpdf');
	await file.saveAs(saved);
	await expect(message(page)).toContainText('Exported vim-pdf-backup-');
	expect(readFileSync(saved).subarray(0, 2).toString()).toBe('PK');

	const other = await otherMachine(browser);
	try {
		const p = other.page;
		await importFiles(p, [saved]);
		await expect(message(p)).toContainText('Imported 1 document, 1 highlight, 1 bookmark');
		// Listed, but its PDF has to be opened once.
		await p.keyboard.press(' ');
		await p.keyboard.press('b');
		await expect(p.getByRole('option').first()).toContainText('PDF missing');
		await p.keyboard.press('Enter');
		await expect(message(p)).toContainText('came from a backup without its file');
		// Opening the file joins it to its annotations.
		await openPaper(p);
		await expect(p.locator('.vp-marks .m-hl')).toHaveCount(1);
		await p.evaluate(() => (window as any).vimPdf.viewer.gotoPage(4));
		await expect(p.locator('.vp-page[data-page="5"] .vp-marks .m-bookmark')).toHaveCount(1);
	} finally {
		await other.ctx.close();
	}
});

test('export with the PDFs (streamed to the chosen file in Chromium); deletions are not undone by a re-import', async ({
	page,
	browser,
	browserName,
}, info) => {
	if (browserName === 'chromium') {
		// The save picker is a native dialog: answer it with a file in the site's storage.
		await page.addInitScript(() => {
			(window as any).showSaveFilePicker = async () =>
				(await navigator.storage.getDirectory()).getFileHandle('picked.vimpdf', { create: true });
		});
	} else await page.addInitScript(noSavePicker);
	await start(page);
	await openPaper(page);
	await annotate(page);

	await page.keyboard.press(' ');
	await page.keyboard.press('e');
	await expect(page.getByRole('option').nth(1)).toContainText('Everything, with the PDFs (1 files');
	const saved = info.outputPath('full.vimpdf');
	if (browserName === 'chromium') {
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
		await expect(message(page)).toHaveText('Exported to picked.vimpdf');
		const bytes = await page.evaluate(async () => {
			const f = await (await (await navigator.storage.getDirectory()).getFileHandle('picked.vimpdf')).getFile();
			return Array.from(new Uint8Array(await f.arrayBuffer()));
		});
		writeFileSync(saved, Buffer.from(bytes));
	} else {
		const dl = page.waitForEvent('download');
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
		await (await dl).saveAs(saved);
	}
	expect(readFileSync(saved).length).toBeGreaterThan(readFileSync(fixture('paper.pdf')).length);

	const other = await otherMachine(browser);
	try {
		const p = other.page;
		await importFiles(p, [saved]);
		await expect(message(p)).toContainText('Imported 1 document, 1 PDF, 1 highlight, 1 bookmark');
		// The PDF came along: it opens straight away, with its highlight.
		await expect(status(p)).toHaveText(/\/ 24$/);
		await expect(p.locator('.vp-marks .m-hl')).toHaveCount(1);

		// Delete the highlight here, then import the same backup again: it stays deleted.
		await p.evaluate(() => (window as any).vimPdf.viewer.gotoPage(0));
		const hl = await textAt(p, 0, 'brown');
		await p.mouse.click(hl.mid, hl.y);
		await expect(p.locator('.vp-marks .m-hl-cur')).toHaveCount(1);
		await p.keyboard.press('d');
		await p.keyboard.press('h');
		await expect(p.locator('.vp-marks .m-hl')).toHaveCount(0);
		await importFiles(p, [saved]);
		await expect(message(p)).toContainText('1 deleted here since the backup, not restored');
		await expect(p.locator('.vp-marks .m-hl')).toHaveCount(0);
		await p.evaluate(() => (window as any).vimPdf.viewer.gotoPage(4));
		await expect(p.locator('.vp-page[data-page="5"] .vp-marks .m-bookmark')).toHaveCount(1);
	} finally {
		await other.ctx.close();
	}
});

test('download a copy with the annotations embedded', async ({ page }, info) => {
	await page.addInitScript(noSavePicker);
	await start(page);
	await openPaper(page);
	await annotate(page);
	const dl = page.waitForEvent('download');
	await command(page, 'embed_annotations');
	const file = await dl;
	expect(file.suggestedFilename()).toMatch(/ \(annotated\)\.pdf$/);
	const out = info.outputPath('annotated.pdf');
	await file.saveAs(out);
	const pdf = readFileSync(out).toString('latin1');
	expect(pdf.startsWith('%PDF-')).toBe(true);
	expect(pdf).toMatch(/\/Subtype\s*\/Highlight/);
	expect(pdf).toMatch(/\/Subtype\s*\/Text/);
	expect(pdf).toContain('Background starts');
	await expect(message(page)).toContainText('(1 highlights, 1 bookmarks)');
});

test('macros: edit, run, bind to a key; the sandbox has no network or storage', async ({ page, browserName, context }) => {
	if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	await start(page);
	await openPaper(page);

	await command(page, 'macros_user');
	const editor = page.getByRole('textbox', { name: 'macros.js' });
	await expect(editor).toHaveValue(/macro\('copy_citation'/);
	await page.keyboard.press('Control+s');
	await expect(message(page)).toHaveText('Saved macros.js');

	await command(page, 'macro_copy_citation');
	await expect(message(page)).toHaveText('Citation copied');
	if (browserName === 'chromium') expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/, page 1$/);

	// A macro sees no network or storage functions; vp.goto moves.
	await command(page, 'macros_user');
	await editor.fill(
		[
			"macro('probe', 'What can a macro reach?', async (vp) => {",
			"\tawait vp.flash([typeof fetch, typeof XMLHttpRequest, typeof WebSocket, typeof indexedDB, typeof importScripts].join(' '));",
			'});',
			"macro('third', 'Go to page 3', (vp) => vp.goto(2));",
			"macro('bad', 'Throws', () => { throw new Error('nope'); });",
		].join('\n'),
	);
	await page.keyboard.press('Control+s');
	await expect(message(page)).toHaveText('Saved macros.js');
	await command(page, 'macro_probe');
	await expect(message(page)).toHaveText('undefined undefined undefined undefined undefined');
	await command(page, 'macro_bad');
	await expect(message(page)).toHaveText('macro_bad: nope');

	// Bound in keys_user like any command.
	await command(page, 'keys_user');
	const keys = page.getByRole('textbox', { name: 'keys_user.config' });
	await keys.fill('macro_third <leader>m\n');
	await page.keyboard.press('Control+s');
	await expect(message(page)).toHaveText('Saved keys_user.config');
	await page.keyboard.press(' ');
	await page.keyboard.press('m');
	await expect(status(page)).toHaveText('3 / 24');

	// "execute" lists the macros.
	await command(page, 'execute');
	await expect(page.getByRole('option')).toHaveCount(3);
	await page.keyboard.press('Escape');

	// A mistake is reported with its line, and nothing is saved.
	await command(page, 'macros_user');
	await editor.fill("macro('ok', () => {});\nmacro('broken', () => {\n");
	await page.keyboard.press('Control+s');
	// Chromium names the line; Firefox gives no details for a syntax error in a worker.
	await expect(page.locator('.issues li')).toHaveText(browserName === 'firefox' ? /syntax error/i : /^Line 3: SyntaxError/);
	await editor.fill("macro('ok', () => {});\nmacro('ok', () => {});\n");
	await page.keyboard.press('Control+s');
	await expect(page.locator('.issues li')).toHaveText('Line 2: macro ok is defined twice');
	await page.keyboard.press('Escape');
	// The saved macros still work after a reload.
	await page.reload();
	await expect(status(page)).toHaveText(/\/ 24$/);
	await command(page, 'macro_probe');
	await expect(message(page)).toHaveText('undefined undefined undefined undefined undefined');
});

test('search the web for the selection, open a selected URL', async ({ page }) => {
	await page.addInitScript(() => {
		(window as any).opened = [];
		window.open = ((...a: unknown[]) => ((window as any).opened.push(a), null)) as typeof window.open;
	});
	await start(page);
	await openPaper(page);
	const opened = () => page.evaluate(() => (window as any).opened as string[][]);

	await select(page, 0, 'quick brown fox');
	await page.keyboard.press('s');
	await page.keyboard.press('s');
	await expect.poll(opened).toEqual([['https://scholar.google.com/scholar?q=quick%20brown%20fox', '_blank', 'noopener,noreferrer']]);

	await page.evaluate(() => (window as any).vimPdf.viewer.gotoPage(2));
	await expect(status(page)).toHaveText('3 / 24');
	await select(page, 2, 'https://example.com/paper');
	await command(page, 'open_selected_url');
	await expect.poll(async () => (await opened())[1]?.[0]).toBe('https://example.com/paper');

	await select(page, 2, 'Details');
	await page.keyboard.press('s');
	await page.keyboard.press('q');
	await expect(message(page)).toHaveText('search_url_q is not set (prefs_user)');
});

test('enter a password later', async ({ page }) => {
	await start(page);
	await page.locator('input.file-input').setInputFiles(fixture('locked.pdf'));
	await expect(page.getByRole('dialog', { name: 'This PDF needs a password' })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.getByRole('dialog')).toHaveCount(0);
	await command(page, 'enter_password');
	await expect(page.getByRole('dialog', { name: 'This PDF needs a password' })).toBeVisible();
	await page.keyboard.type('secret');
	await page.keyboard.press('Enter');
	await expect(status(page)).toHaveText(/^1 \/ \d+$/);
});
