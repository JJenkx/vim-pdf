// End-to-end tests that drive the app by keyboard, plus the privacy checks.
// Run `npm run fixtures` first. HEADED=1 shows real browser windows.
import { expect, test, type Page } from './fixtures';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

interface Probe {
	requests: string[];
	errors: string[];
}

async function start(page: Page): Promise<Probe> {
	const probe: Probe = { requests: [], errors: [] };
	page.on('request', (r) => probe.requests.push(r.url()));
	page.on('console', (m) => {
		if (m.type() === 'error') probe.errors.push(m.text());
	});
	page.on('pageerror', (e) => probe.errors.push(String(e)));
	await page.addInitScript(() => {
		document.addEventListener('securitypolicyviolation', (e) => {
			console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`);
		});
	});
	await page.goto('./');
	await expect(page.getByRole('heading', { name: 'Vim PDF' })).toBeVisible();
	return probe;
}

const PAGES: Record<string, number> = { 'paper.pdf': 24, 'second.pdf': 6, 'book-1000.pdf': 1000, 'locked.pdf': 24 };

/** Open a fixture and wait until it is the displayed document. */
async function open(page: Page, name: string, wait = true) {
	await page.locator('input.file-input').setInputFiles(fixture(name));
	if (wait) await expect(status(page)).toHaveText(new RegExp(`/ ${PAGES[name]}$`));
}

const status = (page: Page) => page.getByTestId('page');

/**
 * Wait for rendering to settle and check the current page has PDF pixels on it.
 * (The current page, not the first slot in the DOM: a neighbour may still show its small
 * preview, which has too few pixels to sample. Its tiles count too: a page wider than the
 * screen, as after rotating, is drawn sharp in tiles over a preview.)
 */
async function expectPainted(page: Page) {
	await expect
		.poll(
			() =>
				page.evaluate(() => {
					const cur = (window as any).vimPdf.viewer.currentPage + 1;
					let dark = 0;
					for (const c of document.querySelectorAll<HTMLCanvasElement>(`.vp-page[data-page="${cur}"] canvas.vp-base, .vp-page[data-page="${cur}"] canvas.vp-tile`)) {
						if (!c.width) continue;
						const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
						for (let i = 0; i < d.length; i += 4 * 7) if (d[i] < 128) dark++;
					}
					return dark;
				}),
			{ timeout: 15_000 },
		)
		.toBeGreaterThan(50);
}

async function keys(page: Page, seq: string[]) {
	for (const k of seq) await page.keyboard.press(k);
}

test.beforeEach(async ({ context }) => {
	await context.clearCookies();
});

test('opens a PDF, renders it, and navigates by keyboard', async ({ page }) => {
	const probe = await start(page);
	await open(page, 'paper.pdf');
	await expect(status(page)).toHaveText('1 / 24');
	await expectPainted(page);
	await expect(page.locator('.status .title')).toHaveText('Fixture Paper');

	await keys(page, ['5', 'g', 'g']);
	await expect(status(page)).toHaveText(/^5 \//);
	await keys(page, ['G']);
	await expect(status(page)).toHaveText('24 / 24');
	await keys(page, ['g', 'g']);
	await expect(status(page)).toHaveText(/^1 \//);

	// j/k scroll by lines, Ctrl-D by a screen, Ctrl-PageDown by a page.
	const top0 = await page.locator('.vp-scroller').evaluate((e) => e.scrollTop);
	await keys(page, ['j', 'j', 'j']);
	const top1 = await page.locator('.vp-scroller').evaluate((e) => e.scrollTop);
	expect(top1).toBeGreaterThan(top0);
	await keys(page, ['k', 'k', 'k']);
	await expect.poll(() => page.locator('.vp-scroller').evaluate((e) => e.scrollTop)).toBe(top0);
	await keys(page, ['Control+d']);
	expect(await page.locator('.vp-scroller').evaluate((e) => e.scrollTop)).toBeGreaterThan(top0 + 300);
	await keys(page, ['g', 'g', 'Control+PageDown', 'Control+PageDown']);
	await expect(status(page)).toHaveText(/^3 \//);
	await expectPainted(page);

	expect(probe.errors).toEqual([]);
});

test('marks, history, table of contents and the command palette', async ({ page }) => {
	const probe = await start(page);
	await open(page, 'paper.pdf');
	await expect(status(page)).toHaveText('1 / 24');

	await keys(page, ['7', 'g', 'g', 'm', 'a', 'G']);
	await expect(status(page)).toHaveText('24 / 24');
	await keys(page, ['`', 'a']);
	await expect(status(page)).toHaveText(/^7 \//);

	// Backspace (prev_state) returns to where the mark jump started; Shift-Backspace forward.
	await keys(page, ['Backspace']);
	await expect(status(page)).toHaveText('24 / 24');
	await keys(page, ['Shift+Backspace']);
	await expect(status(page)).toHaveText(/^7 \//);

	// Table of contents: fuzzy filter, Enter jumps.
	await keys(page, ['t']);
	const filter = page.getByRole('combobox');
	await expect(filter).toBeFocused();
	await filter.fill('meth');
	await keys(page, ['Enter']);
	await expect(status(page)).toHaveText(/^10 \//);

	// Chapter navigation.
	await keys(page, ['g', 'c']);
	await expect(status(page)).toHaveText(/^16 \//);
	await keys(page, ['g', 'C']);
	await expect(status(page)).toHaveText(/^10 \//);

	// Palette: a number goes to that page; command names run.
	await keys(page, [':']);
	await page.getByRole('combobox').fill('12');
	await keys(page, ['Enter']);
	await expect(status(page)).toHaveText(/^12 \//);
	await keys(page, [':']);
	await page.getByRole('combobox').fill('dark mode');
	await keys(page, ['Enter']);
	await expect(page.locator('.root')).toHaveClass(/mode-dark/);
	await keys(page, ['F8']);
	await expect(page.locator('.root')).not.toHaveClass(/mode-dark/);

	// Escape closes a panel.
	await keys(page, ['t']);
	await expect(page.getByRole('dialog')).toBeVisible();
	await keys(page, ['Escape']);
	await expect(page.getByRole('dialog')).toHaveCount(0);

	expect(probe.errors).toEqual([]);
});

test('zoom, fit and rotate keep the position', async ({ page }) => {
	await start(page);
	await open(page, 'paper.pdf');
	await keys(page, ['4', 'g', 'g']);
	await expect(status(page)).toHaveText(/^4 \//);
	const zoom = page.getByTestId('zoom');
	const z0 = parseInt((await zoom.textContent())!, 10);
	await keys(page, ['+', '+']);
	await expect.poll(async () => parseInt((await zoom.textContent())!, 10)).toBeGreaterThan(z0 * 1.3);
	// After zooming stops the layout is recomputed and pages are sharp again.
	await page.waitForTimeout(400);
	await expect(page.locator('.vp-page canvas.vp-tile').first()).toBeVisible();
	await expect(status(page)).toHaveText(/^4 \//);
	await keys(page, ['=']);
	await expect.poll(async () => parseInt((await zoom.textContent())!, 10)).toBe(z0);
	await expectPainted(page);
	await keys(page, ['r']);
	await expect(status(page)).toHaveText(/^4 \//);
	await expectPainted(page);
	await keys(page, ['R']);
});

test('leader key popup, library and switching documents', async ({ page }) => {
	const probe = await start(page);
	await open(page, 'paper.pdf');
	await keys(page, ['9', 'g', 'g']);
	await expect(status(page)).toHaveText(/^9 \//);
	await open(page, 'second.pdf');
	await expect(status(page)).toHaveText('1 / 6');

	// Pausing after the leader shows the key hint popup with live data.
	await keys(page, ['Space']);
	const popup = page.locator('.which-key');
	await expect(popup).toBeVisible();
	await expect(popup).toContainText('Library: recent documents');
	// It waits while the reader reads: no timeout drops the leader.
	await page.waitForTimeout(1500);
	await expect(popup).toBeVisible();
	await keys(page, ['1']);
	// Space 1 = most recent other document.
	await expect(status(page)).toHaveText(/^9 \/ 24/);

	// Leader Leader goes back.
	await keys(page, ['Space', 'Space']);
	await expect(status(page)).toHaveText('1 / 6');

	// Library picker.
	await keys(page, ['Space', 'b']);
	await expect(page.getByRole('dialog', { name: 'Library' })).toBeVisible();
	await page.getByRole('combobox').fill('paper');
	await keys(page, ['Enter']);
	await expect(status(page)).toHaveText(/^9 \/ 24/);
	expect(probe.errors).toEqual([]);
});

test('reopens the last document at its position after a reload', async ({ page }) => {
	await start(page);
	await open(page, 'paper.pdf');
	await keys(page, ['1', '3', 'g', 'g']);
	await expect(status(page)).toHaveText(/^13 \//);
	// Reload at once: the position must survive even when the page closes right after a jump.
	await page.reload();
	await expect(status(page)).toHaveText(/^13 \/ 24/);
	await expectPainted(page);
});

test('global marks jump across documents', async ({ page }) => {
	await start(page);
	await open(page, 'paper.pdf');
	await keys(page, ['2', '0', 'g', 'g', 'm', 'Q']);
	await open(page, 'second.pdf');
	await expect(status(page)).toHaveText('1 / 6');
	await keys(page, ['`', 'Q']);
	await expect(status(page)).toHaveText(/^20 \/ 24/);
	await keys(page, ['m', 'z']);
	await open(page, 'second.pdf');
	await keys(page, ['`', 'z']);
	await expect(page.locator('.status .message')).toContainText('Mark z is not set');
});

test('password-protected and broken files', async ({ page }) => {
	await start(page);
	await open(page, 'locked.pdf', false);
	const dlg = page.getByRole('dialog', { name: /password/ });
	await expect(dlg).toBeVisible();
	await page.keyboard.type('wrong');
	await keys(page, ['Enter']);
	await expect(page.getByRole('dialog', { name: /Wrong password/ })).toBeVisible();
	await page.keyboard.type('secret');
	await keys(page, ['Enter']);
	await expect(status(page)).toHaveText('1 / 24');
	await expectPainted(page);

	await open(page, 'broken.pdf', false);
	await expect(page.locator('.status .message')).toContainText('Could not open');
});

test('a 1,000-page book opens, jumps and renders', async ({ page }) => {
	const probe = await start(page);
	const t0 = Date.now();
	await open(page, 'book-1000.pdf');
	await expect(status(page)).toHaveText('1 / 1000');
	await expectPainted(page);
	console.log(`book open to first page painted: ${Date.now() - t0} ms`);
	await keys(page, ['G']);
	await expect(status(page)).toHaveText('1000 / 1000');
	await expectPainted(page);
	await keys(page, ['5', '0', '0', 'g', 'g']);
	await expect(status(page)).toHaveText(/^500 \//);
	await expectPainted(page);
	// Hold Ctrl-D: fast scrolling stays responsive and pages get filled.
	for (let i = 0; i < 30; i++) await page.keyboard.press('Control+d');
	await expectPainted(page);
	expect(probe.errors).toEqual([]);
});

test('config editor validates and applies key bindings', async ({ page }) => {
	await start(page);
	await open(page, 'paper.pdf');
	await keys(page, ['Space', ',']);
	const editor = page.getByRole('textbox', { name: 'keys_user.config' });
	await expect(editor).toBeFocused();
	await editor.fill('next_page J\nbogus_command x\n');
	await keys(page, ['Control+s']);
	await expect(page.locator('.issues')).toContainText('Line 2: unknown command: bogus_command');
	await editor.fill('next_page J\n');
	await keys(page, ['Control+s']);
	await expect(page.getByRole('dialog')).toHaveCount(0);
	await keys(page, ['J', 'J']);
	await expect(status(page)).toHaveText(/^3 \//);
});

test('privacy: only the app’s own files are requested, and workers cannot reach the network', async ({ page }) => {
	const probe = await start(page);
	await open(page, 'paper.pdf');
	await expectPainted(page);
	await keys(page, ['G', 'g', 'g', 't', 'Escape']);
	const origin = new URL(page.url()).origin;
	const foreign = probe.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('blob:') && !u.startsWith('data:'));
	expect(foreign).toEqual([]);
	// No request may carry document data: only static app files are fetched.
	const base = (process.env.VITE_BASE ?? '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const allowed = new RegExp(
		`^${base}(|index\\.html|assets/.+|icon[-\\w]*\\.(svg|png)|manifest\\.webmanifest|sw\\.js|workbox-[\\w]+\\.js|registerSW\\.js)$`,
	);
	for (const u of probe.requests.filter((x) => x.startsWith(origin))) {
		expect(new URL(u).pathname).toMatch(allowed);
	}
	// Every worker runs under the page's policy: a network request from inside is blocked.
	const workers = page.workers();
	expect(workers.length).toBeGreaterThanOrEqual(2);
	for (const w of workers) {
		const result = await w.evaluate(async () => {
			let violated = false;
			self.addEventListener('securitypolicyviolation', () => (violated = true));
			try {
				await fetch('https://example.com/');
				return 'fetched';
			} catch {
				await new Promise((r) => setTimeout(r, 50));
				return violated ? 'blocked-by-csp' : 'failed';
			}
		});
		expect(result).toBe('blocked-by-csp');
	}
	expect(probe.errors.filter((e) => !e.includes('example.com'))).toEqual([]);
});

test('previews are cached in OPFS as small images and reused after a reload', async ({ page }) => {
	await start(page);
	await open(page, 'paper.pdf');
	const listPreviews = () =>
		page.evaluate(async () => {
			const root = await navigator.storage.getDirectory();
			const out: { name: string; size: number; dark: number }[] = [];
			try {
				const prev = await root.getDirectoryHandle('previews');
				for await (const [, d] of (prev as any).entries()) {
					for await (const [name, f] of (d as any).entries()) {
						const file = await (f as FileSystemFileHandle).getFile();
						const bmp = await createImageBitmap(file);
						const c = new OffscreenCanvas(bmp.width, bmp.height);
						const ctx = c.getContext('2d')!;
						ctx.drawImage(bmp, 0, 0);
						const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
						let dark = 0;
						for (let i = 0; i < px.length; i += 4) if (px[i] < 128) dark++;
						out.push({ name, size: file.size, dark });
					}
				}
			} catch {
				/* no previews yet */
			}
			return out;
		});
	await expect.poll(async () => (await listPreviews()).length, { timeout: 20_000 }).toBe(24);
	const previews = await listPreviews();
	for (const p of previews) {
		expect(p.size).toBeLessThan(40_000);
		expect(p.dark, `${p.name} has page content`).toBeGreaterThan(20);
	}
	// After a reload every preview comes from the cache: the files are not rewritten.
	const before = await page.evaluate(async () => {
		const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('previews')).entries().next();
		const dir = d.value![1] as FileSystemDirectoryHandle;
		const times: Record<string, number> = {};
		for await (const [n, f] of (dir as any).entries()) times[n] = (await (f as FileSystemFileHandle).getFile()).lastModified;
		return times;
	});
	await page.waitForTimeout(1100);
	await page.reload();
	await expect(status(page)).toHaveText(/\/ 24$/);
	await expectPainted(page);
	await page.waitForTimeout(1500);
	const after = await page.evaluate(async () => {
		const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('previews')).entries().next();
		const dir = d.value![1] as FileSystemDirectoryHandle;
		const times: Record<string, number> = {};
		for await (const [n, f] of (dir as any).entries()) times[n] = (await (f as FileSystemFileHandle).getFile()).lastModified;
		return times;
	});
	expect(after).toEqual(before);
});
