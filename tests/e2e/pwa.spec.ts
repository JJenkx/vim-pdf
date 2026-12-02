// Install, file handling and offline behaviour of the built PWA.
import { chromium } from '@playwright/test';
import { expect, test } from './fixtures';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

test('Chromium sees an installable app that handles .pdf files', async ({ browserName, baseURL }) => {
	test.skip(browserName !== 'chromium', 'installability is reported through the Chrome DevTools Protocol');
	// Default test contexts are incognito, where nothing is installable: use a real profile.
	const profile = mkdtempSync(join(tmpdir(), 'vim-pdf-profile-'));
	const ctx = await chromium.launchPersistentContext(profile, {
		headless: !process.env.HEADED,
		executablePath: process.env.CHROMIUM_PATH || undefined,
	});
	try {
		const page = ctx.pages()[0] ?? (await ctx.newPage());
		await page.goto(baseURL!);
		await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 15_000 });
		const cdp = await ctx.newCDPSession(page);
		const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
		expect(installabilityErrors).toEqual([]);
		const { url } = await cdp.send('Page.getAppManifest');
		expect(url).toMatch(/manifest\.webmanifest$/);
		const manifest = await (await page.request.get(url)).json();
		expect(manifest.display).toBe('standalone');
		// Start URL, scope and the file handler's action all sit at the app's base path.
		const basePath = new URL(baseURL!).pathname;
		expect(new URL(manifest.start_url, url).pathname).toBe(basePath);
		expect(new URL(manifest.scope, url).pathname).toBe(basePath);
		expect(new URL(manifest.file_handlers[0].action, url).pathname).toBe(basePath);
		expect(manifest.launch_handler).toEqual({ client_mode: 'focus-existing' });
		expect(manifest.file_handlers[0].accept).toEqual({ 'application/pdf': ['.pdf'] });
	} finally {
		await ctx.close();
		rmSync(profile, { recursive: true, force: true });
	}
});

test('works offline after the first load, with the library intact', async ({ page, context }) => {
	await page.goto('./');
	await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 15_000 });
	await page.locator('input.file-input').setInputFiles(fixture('paper.pdf'));
	await expect(page.getByTestId('page')).toHaveText('1 / 24');
	await page.keyboard.press('1');
	await page.keyboard.press('1');
	await page.keyboard.press('g');
	await page.keyboard.press('g');
	await expect(page.getByTestId('page')).toHaveText(/^11 \//);
	await page.waitForTimeout(1200);

	await context.setOffline(true);
	await page.reload();
	await expect(page.getByTestId('page')).toHaveText(/^11 \/ 24/);
	// Rendering needs the .wasm, which must come from the service worker cache.
	await expect
		.poll(() =>
			page.evaluate(() => {
				const c = document.querySelector<HTMLCanvasElement>('.vp-page canvas.vp-base');
				return c?.width ?? 0;
			}),
		)
		.toBeGreaterThan(0);
	await page.keyboard.press('G');
	await expect(page.getByTestId('page')).toHaveText('24 / 24');
	await context.setOffline(false);
});
