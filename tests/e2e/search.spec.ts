// Search (/, regex, chapter, n/N) and the tiled grid view, driven by keyboard.
import { expect, test, type Page } from './fixtures';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const status = (page: Page) => page.getByTestId('page');

async function openPaper(page: Page) {
	await page.goto('./');
	await expect(page.getByRole('heading', { name: 'Vim PDF' })).toBeVisible();
	await page.locator('input.file-input').setInputFiles(fixture('paper.pdf'));
	await expect(status(page)).toHaveText(/\/ 24$/);
}

/** Wait until the text worker has read every page. */
async function textDone(page: Page) {
	await page.waitForFunction(() => (window as any).vimPdf.textProgress?.done === true, null, { timeout: 30_000 });
}

test('search finds matches, steps with n/N, and Escape returns to the start', async ({ page }) => {
	await openPaper(page);
	await textDone(page);
	await page.keyboard.press('/');
	const bar = page.getByRole('search');
	await expect(bar).toBeVisible();
	await page.keyboard.type('zebra');
	// Case-insensitive: pages 12, 18 and 23 ("zebras").
	await expect(page.getByTestId('search-status')).toHaveText('1/3');
	await expect(status(page)).toHaveText('12 / 24');
	await expect(page.locator('.vp-marks .m-hit-cur')).toHaveCount(1);
	await page.keyboard.press('Enter');
	await expect(bar).toBeHidden();
	await expect(page.getByTestId('search-count')).toContainText('1/3');
	await page.keyboard.press('n');
	await expect(status(page)).toHaveText('18 / 24');
	await page.keyboard.press('n');
	await expect(status(page)).toHaveText('23 / 24');
	await page.keyboard.press('n');
	await expect(status(page)).toHaveText('12 / 24');
	await page.keyboard.press('N');
	await expect(status(page)).toHaveText('23 / 24');
	// Every step is in the jump history, back to where the search started.
	for (const p of ['12', '23', '18', '12', '1']) {
		await page.keyboard.press('Backspace');
		await expect(status(page)).toHaveText(`${p} / 24`);
	}

	// Smart case: a capital letter matches case.
	await page.keyboard.press('g');
	await page.keyboard.press('g');
	await page.keyboard.press('/');
	await page.keyboard.type('Zebra');
	await expect(page.getByTestId('search-status')).toHaveText('1/1');
	await expect(status(page)).toHaveText('18 / 24');
	await page.keyboard.press('Escape');
	await expect(page.getByRole('search')).toBeHidden();
	await expect(status(page)).toHaveText('1 / 24');
	await expect(page.locator('.vp-marks .m-hit')).toHaveCount(0);
});

test('search joins hyphenated words, regex and chapter search', async ({ page }) => {
	await openPaper(page);
	await textDone(page);
	await page.keyboard.press('/');
	await page.keyboard.type('hyphenated');
	await expect(page.getByTestId('search-status')).toHaveText('1/1');
	await expect(status(page)).toHaveText('3 / 24');
	// The match covers both lines.
	await expect(page.locator('.vp-marks .m-hit')).toHaveCount(2);
	await page.keyboard.press('Escape');

	await page.evaluate(() => (window as any).vimPdf.run('regex_search'));
	await page.keyboard.type('line \\d+ of page 2\\b');
	await expect(page.getByTestId('search-status')).toHaveText('1/30');
	await page.keyboard.press('Escape');
	await page.evaluate(() => (window as any).vimPdf.run('regex_search'));
	await page.keyboard.type('(unclosed');
	await expect(page.getByTestId('search-status')).toContainText(/Invalid|unterminated|missing/i);
	await page.keyboard.press('Escape');

	// Chapter search: only the current chapter's pages (Method: pages 10-15).
	await page.evaluate(() => (window as any).vimPdf.viewer.gotoPage(11));
	await expect(status(page)).toHaveText('12 / 24');
	await page.evaluate(() => (window as any).vimPdf.run('chapter_search'));
	await expect(page.getByRole('search')).toContainText('pages 10–15');
	await page.keyboard.type('line 1 of');
	await expect(page.getByTestId('search-status')).toHaveText(/^\d+\/6$/);
	await page.keyboard.press('Escape');
});

test('search works before the text is fully read and updates as pages arrive', async ({ page }) => {
	await page.goto('./');
	await page.locator('input.file-input').setInputFiles(fixture('book-1000.pdf'));
	await expect(status(page)).toHaveText(/\/ 1000$/);
	await page.keyboard.press('/');
	await page.keyboard.type('line 3 of page 999.');
	await expect(page.getByTestId('search-status')).toHaveText('1/1', { timeout: 60_000 });
	await expect(status(page)).toHaveText('999 / 1000');
	await page.keyboard.press('Enter');
});

test('a search made before text reading has started finds matches', async ({ page }) => {
	// Text reading waits for the first sharp page (or 1.5 s); on a slow machine a search
	// can come first, and went to the previous document (or to none: "no document").
	// Reopening a library document and searching as its text work is set up gets there.
	await openPaper(page);
	await page.locator('input.file-input').setInputFiles(fixture('second.pdf'));
	await expect(status(page)).toHaveText('1 / 6');
	// The text worker has moved on to second.pdf.
	await expect.poll(() => page.evaluate(() => (window as any).vimPdf.textHash === (window as any).vimPdf.hash)).toBe(true);
	const waiting = await page.evaluate(async () => {
		const app = (window as any).vimPdf;
		const hash = app.docs.find((d: any) => d.fileName === 'paper.pdf').hash;
		// Search the moment the new document's text work is set up (and deferred).
		const openText = app.openText;
		let notStarted = false;
		app.openText = function (...args: unknown[]) {
			app.openText = openText;
			// As on a slow machine: the first page is not sharp yet, so text work waits.
			app.viewer.stats.firstSharpMs = 0;
			openText.apply(app, args);
			notStarted = app.textHash !== hash;
			app.search.run('zebra');
		};
		await app.openHash(hash);
		return notStarted;
	});
	expect(waiting).toBe(true);
	await expect
		.poll(() => page.evaluate(() => [(window as any).vimPdf.search.error, (window as any).vimPdf.search.hits.length > 0]))
		.toEqual(['', true]);
});

test('grid view: Leader g, h/j/k/l, Enter, and zooming out', async ({ page }) => {
	await openPaper(page);
	await page.keyboard.press('Space');
	await page.keyboard.press('g');
	await expect(page.locator('.status')).toContainText('grid');
	const cols = await page.evaluate(() => (window as any).vimPdf.viewer.cols);
	expect(cols).toBeGreaterThanOrEqual(2);
	await expect(page.locator('.vp-page.vp-focus')).toHaveAttribute('data-page', '1');
	await page.keyboard.press('j');
	await expect(page.locator('.vp-page.vp-focus')).toHaveAttribute('data-page', String(1 + cols));
	await expect(status(page)).toHaveText(`${1 + cols} / 24`);
	await page.keyboard.press('l');
	await expect(page.locator('.vp-page.vp-focus')).toHaveAttribute('data-page', String(2 + cols));
	await page.keyboard.press('3');
	await page.keyboard.press('h');
	await expect(page.locator('.vp-page.vp-focus')).toHaveAttribute('data-page', String(cols - 1));
	await page.keyboard.press('k');
	await expect(page.locator('.vp-page.vp-focus')).toHaveAttribute('data-page', '1');
	await page.keyboard.press('2');
	await page.keyboard.press('l');
	// Enter opens the outlined page in one column, at fit width.
	await page.keyboard.press('Enter');
	await expect(page.locator('.status')).not.toContainText('grid');
	await expect(status(page)).toHaveText('3 / 24');
	expect(await page.evaluate(() => (window as any).vimPdf.viewer.cols)).toBe(1);

	// Zooming out until two pages fit switches to the grid (the widest page, a landscape
	// one here, sets the cell width); zooming back in switches back.
	for (let i = 0; i < 7; i++) await page.keyboard.press('-');
	await expect(page.locator('.status')).toContainText('grid');
	await expect(page.locator('.vp-page.vp-focus')).toHaveAttribute('data-page', '3');
	for (let i = 0; i < 7; i++) await page.keyboard.press('+');
	await expect(page.locator('.status')).not.toContainText('grid');
	await expect(status(page)).toHaveText('3 / 24');
});

test('grid cells show match counts', async ({ page }) => {
	await openPaper(page);
	await textDone(page);
	await page.keyboard.press('/');
	await page.keyboard.type('line 1 of page 1');
	// Pages 1 and 10-19 ("line 1 of page 1", "page 10" ...), plus "line 1 of page 1x" lines.
	await expect(page.getByTestId('search-status')).toHaveText('1/11');
	await page.keyboard.press('Enter');
	await page.keyboard.press('Space');
	await page.keyboard.press('g');
	await expect(page.locator('.vp-page[data-page="1"] .vp-badge')).toHaveText('1');
	await expect(page.locator('.vp-page[data-page="12"] .vp-badge')).toHaveText('1');
	await expect(page.locator('.vp-page[data-page="2"] .vp-badge')).toHaveCount(0);
	// Clicking a cell outlines it; a double click opens it.
	await page.locator('.vp-page[data-page="2"]').dblclick();
	await expect(page.locator('.status')).not.toContainText('grid');
	await expect(status(page)).toHaveText('2 / 24');
});

test('library search: words across documents, background indexing, opening a result', async ({ page }) => {
	await openPaper(page);
	await textDone(page);
	// The second document is opened, then left before its text is read; the paper is
	// opened again, and the second one is indexed in the background.
	await page.locator('input.file-input').setInputFiles(fixture('second.pdf'));
	await expect(status(page)).toHaveText(/\/ 6$/);
	await page.keyboard.press('Space');
	await page.keyboard.press('Space');
	await expect(status(page)).toHaveText(/\/ 24$/);
	// (Synchronous on purpose: an async predicate returns a promise, which counts as true.)
	await page.waitForFunction(
		() => {
			const docs = (window as any).vimPdf.docs;
			return docs.length === 2 && docs.every((d: any) => d.textDone);
		},
		null,
		{ timeout: 30_000, polling: 500 },
	);

	await page.keyboard.press('Space');
	await page.keyboard.press('s');
	const picker = page.getByRole('dialog', { name: 'Search the library' });
	await expect(picker).toBeVisible();
	await expect(picker.getByRole('option')).toHaveCount(0);
	// Words on the same page, in both documents.
	await page.keyboard.type('quick fox');
	await expect(picker.getByRole('option')).toHaveCount(2);
	await expect(page.getByTestId('picker-note')).toContainText('2 documents');
	await page.keyboard.press('Control+a');
	// A prefix while typing: "zeb" finds zebra and zebras, in the paper only.
	await page.keyboard.type('zeb');
	await expect(picker.getByRole('option')).toHaveCount(1);
	await expect(picker.getByRole('option')).toContainText('Fixture Paper');
	await expect(picker.getByRole('option')).toContainText('pages 12, 18, 23');
	await page.keyboard.type('ra crossing');
	await expect(picker.getByRole('option')).toContainText('page 12');
	await page.keyboard.press('Enter');
	await expect(status(page)).toHaveText('12 / 24');
	await expect(page.locator('.vp-page[data-page="12"] .vp-marks .m-hit')).toHaveCount(2);
});
