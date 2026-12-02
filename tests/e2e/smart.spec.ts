// Phase 4: keyboard hints, links, smart jump, overview, portals and the helper, fast read.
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
	await page.waitForFunction(() => (window as any).vimPdf.textProgress?.done === true, null, { timeout: 30_000 });
}

async function gotoPage(page: Page, n: number) {
	await page.keyboard.type(String(n));
	await page.keyboard.type('gg');
	await expect(status(page)).toHaveText(new RegExp(`^${n} /`));
}

/** The hint labels on screen, with the text under each. */
async function hintLabels(page: Page): Promise<{ label: string; text: string; page: number }[]> {
	return page.evaluate(async () => {
		const app = (window as any).vimPdf;
		const out = [];
		for (const t of app.hints.targets) {
			const c = await app.chars.get(t.page);
			// Characters whose centre is inside the target's rectangle.
			let text = '';
			for (let i = 0; i < c.text.length; i++) {
				const [x0, y0, x1, y1] = c.boxes.slice(i * 4, i * 4 + 4);
				const cx = (x0 + x1) / 2;
				const cy = (y0 + y1) / 2;
				if (cx >= t.r[0] && cx <= t.r[2] && cy >= t.r[1] && cy <= t.r[3]) text += c.text[i];
			}
			out.push({ label: t.label, text, page: t.page });
		}
		return out;
	});
}

async function textPoint(page: Page, pageIndex: number, needle: string) {
	return page.evaluate(
		async ([p, n]) => {
			const app = (window as any).vimPdf;
			const c = await app.chars.get(p);
			const i = c.text.indexOf(n);
			if (i < 0) throw new Error(`"${n}" not on page ${p + 1}`);
			const r = app.viewer.clientRect(p, Array.from(c.boxes.slice(i * 4 + 4, i * 4 + 8)));
			return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 };
		},
		[pageIndex, needle] as const,
	);
}

test('open_link: hints over links follow internal links and open web links in a new tab', async ({ page }) => {
	await openPaper(page);
	await gotoPage(page, 3);
	// Record window.open instead of opening a site.
	await page.evaluate(() => {
		(window as any).opened = [];
		window.open = ((...a: unknown[]) => ((window as any).opened.push(a), null)) as typeof window.open;
	});
	await page.keyboard.press('f');
	await expect(page.getByTestId('hint-mode')).toHaveText('open link');
	await expect(page.locator('.vp-marks .m-hint')).toHaveCount(2);
	const labels = await hintLabels(page);
	const web = labels.find((l) => l.text.includes('example.com'))!;
	const internal = labels.find((l) => l.text.includes('Figure'))!;
	expect(web && internal, JSON.stringify(labels)).toBeTruthy();

	await page.keyboard.type(web.label);
	await expect(page.locator('.vp-marks .m-hint')).toHaveCount(0);
	expect(await page.evaluate(() => (window as any).opened)).toEqual([['https://example.com/paper', '_blank', 'noopener,noreferrer']]);
	await expect(message(page)).toContainText('Opened https://example.com/paper');

	// Escape cancels; a wrong letter is ignored.
	await page.keyboard.press('f');
	await page.keyboard.press('Escape');
	await expect(page.locator('.vp-marks .m-hint')).toHaveCount(0);
	await expect(page.getByTestId('hint-mode')).toHaveCount(0);

	await page.keyboard.press('f');
	await page.keyboard.type(internal.label);
	await expect(status(page)).toHaveText('12 / 24');
	await page.keyboard.press('Backspace'); // prev_state
	await expect(status(page)).toHaveText('3 / 24');

	// A click on a link follows it too.
	const pt = await textPoint(page, 2, 'Figure 2');
	await page.mouse.click(pt.x, pt.y);
	await expect(status(page)).toHaveText('12 / 24');
});

test('smart jump and overview find figures and bibliography entries from the text', async ({ page }) => {
	await openPaper(page);
	await gotoPage(page, 3);

	// F: hints over references; the citation [3] goes to the bibliography entry on page 23.
	await page.keyboard.press('F');
	await expect(page.getByTestId('hint-mode')).toHaveText('smart jump');
	const labels = await hintLabels(page);
	const cite = labels.find((l) => l.text === '[3]');
	expect(cite, JSON.stringify(labels)).toBeTruthy();
	await page.keyboard.type(cite!.label);
	await expect(status(page)).toHaveText('23 / 24');
	await expect(message(page)).toContainText('reference [3]: page 23');
	await page.keyboard.press('Backspace');
	await expect(status(page)).toHaveText('3 / 24');

	// l (overview_definition) previews the reference under the mouse without moving.
	const pt = await textPoint(page, 2, '[3]');
	await page.mouse.move(pt.x, pt.y);
	await page.keyboard.press('l');
	const ov = page.getByTestId('overview');
	await expect(ov).toBeVisible();
	await expect(page.getByTestId('overview-caption')).toContainText('reference [3] · page 23');
	// The reference is near the top of the screen, so the overview sits at the bottom.
	await expect(ov).toHaveClass(/bottom/);
	await expect(ov.locator('canvas')).toBeVisible();
	const painted = await ov.locator('canvas').evaluate((c: HTMLCanvasElement) => {
		const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
		let dark = 0;
		for (let i = 0; i < d.length; i += 4) if (d[i] < 128) dark++;
		return { w: c.width, dark };
	});
	expect(painted.w).toBeGreaterThan(100);
	expect(painted.dark).toBeGreaterThan(50);
	await expect(status(page)).toHaveText('3 / 24');
	await page.keyboard.press('Escape');
	await expect(ov).toBeHidden();

	// Middle click jumps to the reference under the pointer.
	await page.mouse.click(pt.x, pt.y, { button: 'middle' });
	await expect(status(page)).toHaveText('23 / 24');
	await page.keyboard.press('Backspace');
	await expect(status(page)).toHaveText('3 / 24');

	// Clicking an overview goes there.
	await page.mouse.move(pt.x, pt.y);
	await page.keyboard.press('l');
	await expect(ov).toBeVisible();
	await ov.click();
	await expect(ov).toBeHidden();
	await expect(status(page)).toHaveText('23 / 24');
});

test('portals: make one, see it in the helper pane and pop-out window, go, edit and delete', async ({ page, context }) => {
	await openPaper(page);
	await gotoPage(page, 3);
	await page.keyboard.press('p');
	await expect(page.getByTestId('portal-pending')).toHaveText('portal from page 3 →');
	await gotoPage(page, 12);
	await page.keyboard.press('p');
	await expect(page.getByTestId('portal-pending')).toHaveCount(0);
	await expect(message(page)).toContainText('Portal from page 3 to page 12');
	await gotoPage(page, 3);
	await expect(page.locator('.vp-marks .m-portal')).toHaveCount(1);

	// Space h: the helper pane shows the destination.
	await page.keyboard.press(' ');
	await page.keyboard.press('h');
	const pane = page.getByTestId('helper-pane');
	await expect(pane).toBeVisible();
	await expect(pane.getByTestId('helper-caption')).toContainText('page 12 (portal from page 3)');
	await expect
		.poll(() => pane.getByTestId('helper-canvas').evaluate((c: HTMLCanvasElement) => c.width))
		.toBeGreaterThan(100);

	// Space w pops it out into its own window, and back in.
	const popupP = context.waitForEvent('page');
	await page.keyboard.press(' ');
	await page.keyboard.press('w');
	const popup = await popupP;
	await expect(pane).toBeHidden();
	await expect(popup.getByTestId('helper-caption')).toContainText('page 12');
	await expect.poll(() => popup.getByTestId('helper-canvas').evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(100);
	await page.bringToFront();
	await page.keyboard.press(' ');
	await page.keyboard.press('w');
	await expect(pane).toBeVisible();
	await expect.poll(() => popup.isClosed()).toBe(true);

	// gp goes to the destination; P then Backspace moves the destination.
	await page.keyboard.type('gp');
	await expect(status(page)).toHaveText('12 / 24');
	await page.keyboard.press('Backspace');
	await expect(status(page)).toHaveText('3 / 24');
	await page.keyboard.press('P');
	await expect(status(page)).toHaveText('12 / 24');
	await gotoPage(page, 18);
	// (18gg is a jump of its own, so going back lands on page 12.)
	await page.keyboard.press('Backspace');
	await expect(message(page)).toContainText('Portal destination set to page 18');
	await expect(status(page)).toHaveText('12 / 24');
	await gotoPage(page, 3);
	await expect(pane.getByTestId('helper-caption')).toContainText('page 18');

	// Survives a reload.
	await page.reload();
	await expect(status(page)).toHaveText('3 / 24');
	await expect(page.locator('.vp-marks .m-portal')).toHaveCount(1);
	await page.keyboard.type('gp');
	await expect(status(page)).toHaveText('18 / 24');
	await page.keyboard.press('Backspace');
	await page.keyboard.type('dp');
	await expect(message(page)).toContainText('Deleted the portal on page 3');
	await expect(page.locator('.vp-marks .m-portal')).toHaveCount(0);
});

test('keyboard select, link outlines and fast read', async ({ page, browserName, context }) => {
	await openPaper(page);
	await gotoPage(page, 3);
	await page.keyboard.press('v');
	await expect(page.getByTestId('hint-mode')).toHaveText('select from');
	const labels = await hintLabels(page);
	const from = labels.find((l) => l.text === 'shown')!;
	const to = labels.find((l) => l.text === 'reference')!;
	await page.keyboard.type(from.label);
	await expect(page.getByTestId('hint-mode')).toHaveText('select to');
	await page.keyboard.type(to.label);
	await expect.poll(() => page.evaluate(() => (window as any).vimPdf.selection.text)).toBe('shown in Figure 2, see reference');
	if (browserName === 'chromium') {
		await context.grantPermissions(['clipboard-read', 'clipboard-write']);
		await page.keyboard.press('Control+c');
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('shown in Figure 2, see reference');
	}
	await page.keyboard.press('Escape');

	// F1 outlines links.
	await page.keyboard.press('F1');
	await expect(page.locator('.vp-page[data-page="3"] .vp-marks .m-link')).toHaveCount(2);
	await page.keyboard.press('F1');
	await expect(page.locator('.vp-marks .m-link')).toHaveCount(0);

	// Fast read (from the command palette): word endings fade.
	await page.keyboard.press(':');
	await page.keyboard.type('toggle_fastread');
	await page.keyboard.press('Enter');
	await expect(page.locator('footer.status')).toContainText('fast read');
	await expect.poll(() => page.locator('.vp-page[data-page="3"] .vp-marks .m-fade').count()).toBeGreaterThan(100);
});
