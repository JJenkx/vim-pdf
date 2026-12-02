// Display modes, fitting, file entry points, library management and Safari notices.
import { expect, test, type Page } from './fixtures';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const status = (page: Page) => page.getByTestId('page');

async function open(page: Page, name: string, pages: number) {
	await page.locator('input.file-input').setInputFiles(fixture(name));
	await expect(status(page)).toHaveText(new RegExp(`/ ${pages}$`));
}

async function run(page: Page, command: string) {
	await page.keyboard.press(':');
	await page.getByRole('combobox').fill(command);
	await page.keyboard.press('Enter');
}

const scroller = (page: Page) => page.locator('.vp-scroller');

test('presentation mode shows one page per screen and pages with j/k', async ({ page }) => {
	await page.goto('./');
	await open(page, 'paper.pdf', 24);
	await page.keyboard.press('F5');
	await expect(page.locator('.status .modes')).toContainText('presentation');
	// The whole page fits the viewport height.
	const fits = await page.evaluate(() => {
		const sc = document.querySelector<HTMLElement>('.vp-scroller')!;
		const pg = document.querySelector<HTMLElement>('.vp-page')!;
		return pg.getBoundingClientRect().height <= sc.clientHeight;
	});
	expect(fits).toBe(true);
	await page.keyboard.press('j');
	await expect(status(page)).toHaveText(/^2 \//);
	await page.keyboard.press('j');
	await page.keyboard.press('k');
	await expect(status(page)).toHaveText(/^2 \//);
	await page.keyboard.press('F5');
	await expect(page.locator('.status .modes')).toHaveCount(0);
});

test('smart fit uses the text box, and ^ / $ align with its edges', async ({ page }) => {
	await page.goto('./');
	await open(page, 'paper.pdf', 24);
	const zoom = async () => parseInt((await page.getByTestId('zoom').textContent())!, 10);
	const plain = await zoom();
	// Previews (which measure the margins) must exist first.
	await expect.poll(() => page.evaluate(() => (window as any).vimPdf.viewer.margins.get(0)?.length ?? 0)).toBe(4);
	await page.keyboard.press('F10');
	await expect.poll(zoom).toBeGreaterThan(plain * 1.2);
	// At the smart fit the text box fills the width, so ^ and $ coincide: zoom in first.
	await page.keyboard.press('+');
	await page.keyboard.press('+');
	await page.keyboard.press('^');
	await page.waitForTimeout(400);
	const left = await scroller(page).evaluate((e) => e.scrollLeft);
	await page.keyboard.press('$');
	await expect.poll(() => scroller(page).evaluate((e) => e.scrollLeft)).toBeGreaterThan(left);
	await page.keyboard.press('^');
	await expect.poll(() => scroller(page).evaluate((e) => e.scrollLeft)).toBeLessThanOrEqual(left + 1);
	await page.keyboard.press('=');
	await expect.poll(zoom).toBe(plain);
});

test('Home asks for a page number; Shift-Space and Ctrl-U scroll up', async ({ page }) => {
	await page.goto('./');
	await open(page, 'paper.pdf', 24);
	await page.keyboard.press('Home');
	const input = page.getByRole('spinbutton');
	await expect(input).toBeFocused();
	await input.fill('18');
	await page.keyboard.press('Enter');
	await expect(status(page)).toHaveText(/^18 \//);
	const top = await scroller(page).evaluate((e) => e.scrollTop);
	await page.keyboard.press('Shift+Space');
	await expect.poll(() => scroller(page).evaluate((e) => e.scrollTop)).toBeLessThan(top);
	const top2 = await scroller(page).evaluate((e) => e.scrollTop);
	await page.keyboard.press('Control+u');
	await expect.poll(() => scroller(page).evaluate((e) => e.scrollTop)).toBeLessThan(top2);
});

test('drag-and-drop and paste open files', async ({ page, browserName }) => {
	await page.goto('./');
	await expect(page.getByRole('heading', { name: 'Vim PDF' })).toBeVisible();
	const b64 = readFileSync(fixture('second.pdf')).toString('base64');
	await page.evaluate((data) => {
		const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
		const dt = new DataTransfer();
		dt.items.add(new File([bytes], 'dropped.pdf', { type: 'application/pdf' }));
		window.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, cancelable: true, bubbles: true }));
		window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, cancelable: true, bubbles: true }));
	}, b64);
	await expect(status(page)).toHaveText('1 / 6');
	await expect(page.locator('.drop')).toHaveCount(0);

	// Firefox drops clipboardData from a synthetic ClipboardEvent, so paste is only
	// checked where the event can carry the file.
	if (browserName === 'firefox') return;
	const b64b = readFileSync(fixture('paper.pdf')).toString('base64');
	await page.evaluate((data) => {
		const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
		const dt = new DataTransfer();
		dt.items.add(new File([bytes], 'pasted.pdf', { type: 'application/pdf' }));
		window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, cancelable: true, bubbles: true }));
	}, b64b);
	await expect(status(page)).toHaveText('1 / 24');
});

test('close keeps the document in the library; delete removes it after confirmation', async ({ page }) => {
	await page.goto('./');
	await open(page, 'second.pdf', 6);
	await open(page, 'paper.pdf', 24);
	await page.keyboard.press('Space');
	await page.keyboard.press('x');
	await expect(status(page)).toHaveCount(0);
	await expect(page.getByRole('heading', { name: 'Vim PDF' })).toBeVisible();
	await page.keyboard.press('Space');
	await page.keyboard.press('b');
	const lib = page.getByRole('dialog', { name: 'Library' });
	await expect(lib.getByRole('option')).toHaveCount(2);
	await page.keyboard.press('Enter');
	await expect(status(page)).toHaveText(/\/ 24$/);

	await run(page, 'delete_document');
	await expect(page.getByRole('alertdialog')).toContainText('Fixture Paper');
	await page.keyboard.press('n');
	await expect(page.getByRole('alertdialog')).toHaveCount(0);
	await expect(status(page)).toHaveText(/\/ 24$/);
	await run(page, 'delete_document');
	await page.keyboard.press('y');
	await expect(status(page)).toHaveCount(0);
	await page.keyboard.press('Space');
	await page.keyboard.press('b');
	await expect(page.getByRole('dialog', { name: 'Library' }).getByRole('option')).toHaveCount(1);
	// The stored copy is gone too.
	const files = await page.evaluate(async () => {
		const docs = await (await navigator.storage.getDirectory()).getDirectoryHandle('docs');
		const names: string[] = [];
		for await (const [n] of (docs as any).entries()) names.push(n);
		return names.length;
	});
	expect(files).toBe(1);
});

test('status bar and scroll bar toggles', async ({ page }) => {
	await page.goto('./');
	await open(page, 'paper.pdf', 24);
	await run(page, 'toggle_statusbar');
	await expect(page.locator('footer.status')).toHaveCount(0);
	await run(page, 'toggle_statusbar');
	await expect(page.locator('footer.status')).toBeVisible();
	await run(page, 'toggle_scrollbar');
	await expect(page.locator('.root')).toHaveClass(/no-scrollbar/);
});

test.describe('Safari', () => {
	test.use({
		safariAcknowledged: false,
		userAgent:
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
	});
	test('warns on first run and keeps a banner in a tab', async ({ page }) => {
		await page.goto('./');
		const dlg = page.getByRole('alertdialog', { name: 'Safari may delete your library' });
		await expect(dlg).toBeVisible();
		await page.getByRole('button', { name: 'I understand' }).click();
		await expect(dlg).toHaveCount(0);
		await expect(page.getByText(/Safari tab: data is deleted after 7 days/)).toBeVisible();
		await page.reload();
		await expect(dlg).toHaveCount(0);
		await expect(page.getByText(/Safari tab: data is deleted after 7 days/)).toBeVisible();
	});
});

test('the start screen links to the source code (AGPL) without sending a referrer', async ({ page }) => {
	await page.goto('./');
	const link = page.getByRole('link', { name: 'Source code' });
	await expect(link).toHaveAttribute('href', /^https:\/\/github\.com\/[^/]+\/vim-pdf$/);
	await expect(link).toHaveAttribute('rel', /noreferrer/);
	await expect(page.getByText(/Version \d+\.\d+\.\d+ · Free software under the AGPL-3\.0/)).toBeVisible();
});

test.describe('a private window', () => {
	test.use({ persistentProfile: false });
	test('says why a file cannot be stored when the browser refuses storage', async ({ page, browserName }) => {
		test.skip(browserName !== 'webkit', "only WebKit's private contexts lack the file system");
		await page.goto('./');
		await page.locator('input.file-input').setInputFiles(fixture('paper.pdf'));
		await expect(page.getByRole('status').filter({ hasText: 'Could not store' })).toContainText(/private window/i);
	});
});
