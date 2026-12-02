// Shared test setup. Playwright's default WebKit contexts are ephemeral, like a Safari
// private window, and have no Origin Private File System, so WebKit tests run in a
// persistent profile instead, as a normal Safari window would.
import { test as base, expect, type BrowserContext } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export { expect };
export type { Page } from '@playwright/test';

interface Options {
	/** Start with the Safari storage warning acknowledged (WebKit reports a Safari user agent). */
	safariAcknowledged: boolean;
	/** WebKit only: false keeps Playwright's ephemeral (private-window) context. */
	persistentProfile: boolean;
}

export const test = base.extend<Options>({
	safariAcknowledged: [true, { option: true }],
	persistentProfile: [true, { option: true }],
	context: async (
		{ browserName, context, playwright, baseURL, viewport, userAgent, headless, safariAcknowledged, persistentProfile },
		use,
	) => {
		if (browserName !== 'webkit') return use(context);
		let ctx: BrowserContext = context;
		let dir = '';
		if (persistentProfile) {
			dir = mkdtempSync(join(tmpdir(), 'vim-pdf-webkit-'));
			ctx = await playwright.webkit.launchPersistentContext(dir, { headless, baseURL, viewport, userAgent });
		}
		if (safariAcknowledged) await ctx.addInitScript(() => localStorage.setItem('vim-pdf-safari-ack', '1'));
		await use(ctx);
		if (dir) {
			await ctx.close();
			rmSync(dir, { recursive: true, force: true });
		}
	},
});
