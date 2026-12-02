// Real-world large books (opt-in). REAL_BOOKS is a "|"-separated list of PDF paths;
// files are only read. Large files exercise the on-demand (streamed) read path.
import { expect, test } from '@playwright/test';
import { statSync } from 'node:fs';
import { basename } from 'node:path';

const books = (process.env.REAL_BOOKS ?? '').split('|').filter(Boolean);
test.skip(!books.length, 'set REAL_BOOKS=/a.pdf|/b.pdf');
test.setTimeout(300_000);

async function painted(page: import('@playwright/test').Page) {
	await expect
		.poll(
			() =>
				page.evaluate(() => {
					const cs = [...document.querySelectorAll<HTMLCanvasElement>('.vp-page canvas')].filter((c) => c.width > 0);
					return cs.length;
				}),
			{ timeout: 60_000 },
		)
		.toBeGreaterThan(0);
}

for (const path of books) {
	test(`real book: ${basename(path)} (${Math.round(statSync(path).size / 2 ** 20)} MB)`, async ({ page, browserName }) => {
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(String(e)));
		page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
		await page.goto('./');
		const t0 = Date.now();
		await page.locator('input.file-input').setInputFiles(path);
		await expect(page.getByTestId('page')).toHaveText(/^1 \/ \d+$/, { timeout: 240_000 });
		await painted(page);
		const openMs = Date.now() - t0;
		const pages = Number((await page.getByTestId('page').textContent())!.split('/')[1]);
		await page.keyboard.press('G');
		await expect(page.getByTestId('page')).toHaveText(`${pages} / ${pages}`);
		await painted(page);
		const mid = Math.ceil(pages / 2);
		for (const k of String(mid)) await page.keyboard.press(k);
		await page.keyboard.press('g');
		await page.keyboard.press('g');
		await expect(page.getByTestId('page')).toHaveText(new RegExp(`^${mid} /`));
		const t1 = Date.now();
		for (let i = 0; i < 20; i++) await page.keyboard.press('Control+d');
		await page.waitForTimeout(400);
		const sharp = await page.evaluate(() => (window as any).vimPdf.viewer.stats);
		console.log(
			`${browserName}: ${basename(path)}: ${pages} pages, open+first page ${openMs} ms, ` +
				`20 screens + settle ${Date.now() - t1} ms, max blank ${Math.round(sharp.maxBlankMs)} ms, settle ${Math.round(sharp.settleMs)} ms`,
		);
		await page.screenshot({ path: `test-results/real-${browserName}-${basename(path).slice(0, 30)}.png` });
		expect(errors).toEqual([]);
	});
}
