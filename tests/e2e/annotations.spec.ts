// Mouse selection, copy, highlights and bookmarks.
import { expect, test, type Page } from './fixtures';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const status = (page: Page) => page.getByTestId('page');
const message = (page: Page) => page.locator('footer.status .message');

async function openPaper(page: Page) {
	await page.goto('./');
	await expect(page.getByRole('heading', { name: 'Vim PDF' })).toBeVisible();
	await page.locator('input.file-input').setInputFiles(fixture('paper.pdf'));
	await expect(status(page)).toHaveText(/\/ 24$/);
}

/** Client coordinates of a piece of text on a page (zero-based page index). */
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

async function drag(page: Page, pageIndex: number, needle: string) {
	const r = await textAt(page, pageIndex, needle);
	await page.mouse.move(r.x0, r.y);
	await page.mouse.down();
	await page.mouse.move(r.mid, r.y, { steps: 3 });
	await page.mouse.move(r.x1, r.y, { steps: 3 });
	await page.mouse.up();
}

const selected = (page: Page) => page.evaluate(() => (window as any).vimPdf.selection.text as string);

test('select with the mouse, copy, and highlight', async ({ page, browserName, context }) => {
	await openPaper(page);
	await drag(page, 0, 'quick brown fox');
	await expect.poll(() => selected(page)).toBe('quick brown fox');
	await expect(page.locator('.vp-marks .m-sel')).toHaveCount(1);

	if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	await page.keyboard.press('Control+c');
	await expect(message(page)).toHaveText('Copied 15 characters');
	if (browserName === 'chromium') expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('quick brown fox');

	// h then a letter highlights the selection with that type.
	await page.keyboard.press('h');
	await page.keyboard.press('b');
	await expect(message(page)).toContainText('Highlighted (b): quick brown fox');
	await expect(page.locator('.vp-marks .m-sel')).toHaveCount(0);
	await expect(page.locator('.vp-marks .m-hl')).toHaveCount(1);

	// A double click selects one word.
	const w = await textAt(page, 0, 'lazy');
	await page.mouse.dblclick(w.mid, w.y);
	await expect.poll(() => selected(page)).toBe('lazy');
	await page.keyboard.press('Escape');
	await expect.poll(() => selected(page)).toBe('');

	// Highlights survive a reload.
	await page.reload();
	await expect(status(page)).toHaveText(/\/ 24$/);
	await expect(page.locator('.vp-marks .m-hl')).toHaveCount(1);

	// Clicking a highlight selects it; h + letter retypes it; dh deletes it.
	const hl = await textAt(page, 0, 'brown');
	await page.mouse.click(hl.mid, hl.y);
	await expect(page.locator('.vp-marks .m-hl-cur')).toHaveCount(1);
	await page.keyboard.press('h');
	await page.keyboard.press('c');
	await expect(message(page)).toHaveText('Highlight type changed to c');
	expect(await page.evaluate(() => (window as any).vimPdf.notes.highlights[0].type)).toBe('c');
	await page.keyboard.press('d');
	await page.keyboard.press('h');
	await expect(message(page)).toHaveText('Highlight deleted');
	await expect(page.locator('.vp-marks .m-hl')).toHaveCount(0);
});

test('highlight list, next/previous highlight, select-to-highlight', async ({ page }) => {
	await openPaper(page);
	await page.evaluate(() => (window as any).vimPdf.run('toggle_select_highlight'));
	await expect(message(page)).toContainText('Select to highlight: on');
	// Line 2 of page 1, and a line on page 12 (selections become highlights at once).
	await drag(page, 0, 'Line 2 of page 1');
	await expect(message(page)).toContainText('Highlighted (a): Line 2 of page 1');
	await page.evaluate(() => (window as any).vimPdf.viewer.gotoPage(11));
	await expect(status(page)).toHaveText('12 / 24');
	await drag(page, 11, 'zebra crossing');
	await expect(message(page)).toContainText('Highlighted (a): zebra crossing');
	await page.evaluate(() => (window as any).vimPdf.run('toggle_select_highlight'));

	await page.keyboard.press('g');
	await page.keyboard.press('g');
	await expect(status(page)).toHaveText('1 / 24');
	await page.keyboard.press('Escape');
	for (const k of ['g', 'n', 'h']) await page.keyboard.press(k);
	await expect(page.locator('.vp-marks .m-hl-cur')).toHaveCount(1);
	await expect(status(page)).toHaveText('1 / 24');
	for (const k of ['g', 'n', 'h']) await page.keyboard.press(k);
	await expect(status(page)).toHaveText('12 / 24');
	for (const k of ['g', 'N', 'h']) await page.keyboard.press(k);
	await expect(status(page)).toHaveText('1 / 24');

	// gh lists them; picking one jumps there.
	await page.keyboard.press('g');
	await page.keyboard.press('h');
	const picker = page.getByRole('dialog', { name: 'Highlights' });
	await expect(picker).toBeVisible();
	await expect(picker.getByRole('option')).toHaveCount(2);
	await page.keyboard.type('zebra');
	await page.keyboard.press('Enter');
	await expect(status(page)).toHaveText('12 / 24');
	await expect(page.locator('.vp-page[data-page="12"] .vp-marks .m-hl-cur')).toHaveCount(1);
});

test('bookmarks: add, list, delete', async ({ page }) => {
	await openPaper(page);
	await page.evaluate(() => (window as any).vimPdf.viewer.gotoPage(4));
	await expect(status(page)).toHaveText('5 / 24');
	await page.keyboard.press('b');
	const prompt = page.getByRole('dialog', { name: 'Bookmark on page 5' });
	await expect(prompt).toBeVisible();
	await page.keyboard.type('Background starts');
	await page.keyboard.press('Enter');
	await expect(message(page)).toHaveText('Bookmarked: Background starts');
	await expect(page.locator('.vp-page[data-page="5"] .vp-marks .m-bookmark')).toHaveCount(1);

	await page.keyboard.press('g');
	await page.keyboard.press('g');
	await page.keyboard.press('g');
	await page.keyboard.press('b');
	const picker = page.getByRole('dialog', { name: 'Bookmarks' });
	await expect(picker.getByRole('option')).toHaveCount(1);
	await expect(picker.getByRole('option')).toContainText('Background starts');
	await page.keyboard.press('Enter');
	await expect(status(page)).toHaveText('5 / 24');

	// gB lists bookmarks from every document.
	await page.keyboard.press('g');
	await page.keyboard.press('B');
	await expect(page.getByRole('dialog', { name: 'Bookmarks in every document' }).getByRole('option')).toContainText('Fixture Paper');
	await page.keyboard.press('Escape');

	await page.keyboard.press('d');
	await page.keyboard.press('b');
	await expect(message(page)).toContainText('Deleted bookmark: Background starts');
	await expect(page.locator('.vp-marks .m-bookmark')).toHaveCount(0);
});
