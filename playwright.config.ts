import { defineConfig } from '@playwright/test';

// HEADED=1 runs real browser windows. CHROMIUM_PATH points at a system Chromium/Chrome
// (otherwise Playwright's bundled build is used). WebKit runs when WEBKIT=1 (CI).
export default defineConfig({
	testDir: 'tests/e2e',
	timeout: 60_000,
	expect: { timeout: 10_000 },
	fullyParallel: false,
	workers: 1,
	reporter: [['list']],
	webServer: {
		command: 'npx vite preview --port 4173 --strictPort',
		url: 'http://localhost:4173',
		reuseExistingServer: true,
	},
	use: {
		baseURL: 'http://localhost:4173',
		headless: !process.env.HEADED,
		viewport: { width: 1280, height: 860 },
		trace: 'retain-on-failure',
	},
	projects: [
		{
			name: 'chromium',
			use: { browserName: 'chromium', launchOptions: { executablePath: process.env.CHROMIUM_PATH || undefined } },
		},
		{ name: 'firefox', use: { browserName: 'firefox' } },
		...(process.env.WEBKIT ? [{ name: 'webkit', use: { browserName: 'webkit' as const } }] : []),
	],
});
