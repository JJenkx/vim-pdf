import { defineConfig } from '@playwright/test';

// The app's base path (VITE_BASE, e.g. /vim-pdf/ on GitHub Pages); tests navigate to './'.
const base = process.env.VITE_BASE ?? '/';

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
		url: `http://localhost:4173${base}`,
		reuseExistingServer: true,
	},
	use: {
		baseURL: `http://localhost:4173${base}`,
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
		...(process.env.WEBKIT
			? [
					{
						name: 'webkit',
						use: {
							browserName: 'webkit' as const,
							// WebKit reports a Safari user agent: start with the Safari storage
							// warning acknowledged (features.spec.ts tests the warning itself).
							storageState: {
								cookies: [],
								origins: [{ origin: 'http://localhost:4173', localStorage: [{ name: 'vim-pdf-safari-ack', value: '1' }] }],
							},
						},
					},
				]
			: []),
	],
});
