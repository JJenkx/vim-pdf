/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

const base = process.env.VITE_BASE ?? '/';

/**
 * The Content Security Policy. GitHub Pages can't send headers, so it ships as a
 * <meta> tag. Workers are created from blob: URLs so they inherit it.
 */
export const CSP = [
	"default-src 'none'",
	"script-src 'self' 'wasm-unsafe-eval'",
	"worker-src 'self' blob:",
	"connect-src 'self'",
	"img-src 'self' blob: data:",
	"style-src 'self'",
	"manifest-src 'self'",
	"font-src 'self'",
	"base-uri 'none'",
	"form-action 'none'",
].join('; ');

/** Dev server only: Vite injects <style> tags and talks to its HMR websocket. */
const DEV_CSP = CSP.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'").replace(
	"connect-src 'self'",
	"connect-src 'self' ws: wss:",
);

function csp(): Plugin {
	let dev = false;
	return {
		name: 'vim-pdf-csp',
		configResolved(c) {
			dev = c.command === 'serve' && !c.isProduction;
		},
		transformIndexHtml: {
			order: 'pre',
			handler(html) {
				const policy = dev ? DEV_CSP : CSP;
				return html.replace(
					'<!--CSP-->',
					`<meta http-equiv="Content-Security-Policy" content="${policy}">`,
				);
			},
		},
	};
}

export default defineConfig({
	base,
	define: {
		__APP_VERSION__: JSON.stringify(pkg.version),
		// AGPL: users can always find the source of the version they run.
		__SOURCE_URL__: JSON.stringify(process.env.VITE_SOURCE_URL ?? 'https://github.com/JJenkx/vim-pdf'),
	},
	resolve: {
		alias: [
			{
				// mupdf's package exports hide the .wasm file; expose its URL to the worker bootstrap.
				find: /^mupdf-wasm-url(?=\?|$)/,
				replacement: fileURLToPath(new URL('./node_modules/mupdf/dist/mupdf-wasm.wasm', import.meta.url)),
			},
		],
	},
	plugins: [
		csp(),
		svelte(),
		VitePWA({
			registerType: 'prompt',
			injectRegister: false,
			includeAssets: ['icon.svg'],
			workbox: {
				globPatterns: ['**/*.{js,css,html,wasm,svg,png,webmanifest}'],
				maximumFileSizeToCacheInBytes: 16 * 1024 * 1024,
				navigateFallback: 'index.html',
				cleanupOutdatedCaches: true,
				// Take control on first install so the app works offline without a reload.
				// Updates still wait (no skipWaiting) until the user chooses "Update now".
				clientsClaim: true,
			},
			manifest: {
				name: 'Vim PDF',
				short_name: 'Vim PDF',
				description: 'Keyboard-driven PDF reader. Your files never leave this browser.',
				display: 'standalone',
				start_url: base,
				scope: base,
				background_color: '#1e1e1e',
				theme_color: '#1e1e1e',
				icons: [
					{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
					{ src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
					{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
				],
				// Not in vite-plugin-pwa's types yet; Chromium reads them.
				...({
					launch_handler: { client_mode: 'focus-existing' },
					file_handlers: [{ action: base, accept: { 'application/pdf': ['.pdf'] } }],
				} as object),
			},
		}),
	],
	worker: { format: 'es' },
	build: {
		target: 'es2022',
		modulePreload: { polyfill: false },
		cssCodeSplit: true,
		sourcemap: true,
	},
	test: {
		// CORPUS=<dir of PDFs> adds the real-world corpus check (slow; files are only read).
		include: ['tests/unit/**/*.test.ts', ...(process.env.CORPUS ? ['tests/corpus/**/*.test.ts'] : [])],
		environment: 'node',
	},
});
