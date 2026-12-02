// Performance budgets from the plan, measured in a real browser. Opt-in: BENCH=1.
// Budgets fail the run on Chromium (Chrome/Edge are the target); Firefox and WebKit
// are measured and reported only. Results go to test-results/bench-<browser>.json.
// BENCH_RUNS=N runs it N times and judges the best result of each measurement.
import { expect, test, type Page } from './fixtures';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test.skip(!process.env.BENCH, 'set BENCH=1 to run the benchmarks');
test.setTimeout(180_000);

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

interface Result {
	name: string;
	ms: number;
	budget: number;
}

const p95 = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] ?? NaN;
};

async function openAndWait(page: Page, name: string, pages: number) {
	await page.locator('input.file-input').setInputFiles(fixture(name));
	await expect(page.getByTestId('page')).toHaveText(new RegExp(`/ ${pages}$`), { timeout: 30_000 });
}

/** Time from now (in the page) until the viewer reports its first sharp page. */
async function untilSharp(page: Page, action: () => Promise<void>): Promise<number> {
	await page.evaluate(() => {
		performance.clearMarks('vimpdf:first-sharp');
		performance.mark('bench:t0');
	});
	await action();
	await page.waitForFunction(() => performance.getEntriesByName('vimpdf:first-sharp').length > 0, null, { timeout: 30_000 });
	return page.evaluate(() => {
		const t0 = performance.getEntriesByName('bench:t0').at(-1)!.startTime;
		return performance.getEntriesByName('vimpdf:first-sharp').at(-1)!.startTime - t0;
	});
}

test('performance budgets', async ({ page, browserName }, testInfo) => {
	const results: Result[] = [];
	const add = (name: string, ms: number, budget: number) => results.push({ name, ms: Math.round(ms * 10) / 10, budget });

	await page.goto('./');
	await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 15_000 });

	// Open a new 50 MB file: hash, copy into OPFS, first page sharp.
	add('Open a new 50 MB file (hash, copy, first page)', await untilSharp(page, () => openAndWait(page, 'big-50mb.pdf', 300)), 1000);

	await openAndWait(page, 'paper.pdf', 24);
	await openAndWait(page, 'book-1000.pdf', 1000);

	// Open a library document, first page sharp.
	const paperHash = await page.evaluate(() => (window as any).vimPdf.docs.find((d: any) => d.fileName === 'paper.pdf').hash);
	add(
		'Open a library document, first page sharp',
		await untilSharp(page, () => page.evaluate((h) => (window as any).vimPdf.openHash(h), paperHash)),
		300,
	);

	// Keypress to screen updated (line scroll, mark jump in the same document).
	await page.evaluate(() => ((window as any).vimPdf.keyLatency.length = 0));
	for (let i = 0; i < 40; i++) await page.keyboard.press('j');
	await page.keyboard.press('m');
	await page.keyboard.press('a');
	await page.keyboard.press('G');
	for (let i = 0; i < 10; i++) {
		await page.keyboard.press('`');
		await page.keyboard.press('a');
		await page.keyboard.press('G');
	}
	const lat = await page.evaluate(() => [...(window as any).vimPdf.keyLatency] as number[]);
	add('Keypress to screen updated (p95)', p95(lat), 16.7);

	// Fast scrolling on the 1,000-page book: longest blank page, then time to sharp.
	await page.evaluate((h) => (window as any).vimPdf.openHash(h), await page.evaluate(() => (window as any).vimPdf.docs.find((d: any) => d.fileName === 'book-1000.pdf').hash));
	await expect(page.getByTestId('page')).toHaveText(/\/ 1000$/);
	await page.waitForTimeout(1500); // let background previews start
	await page.evaluate(() => ((window as any).vimPdf.viewer.stats.maxBlankMs = 0));
	await page.evaluate(
		() =>
			new Promise<void>((resolve) => {
				const sc = (window as any).vimPdf.viewer.scroller as HTMLElement;
				const end = performance.now() + 3000;
				const step = () => {
					sc.scrollTop += sc.clientHeight * 0.6; // ~36 screens per second at 60 Hz
					if (performance.now() < end) requestAnimationFrame(step);
					else resolve();
				};
				requestAnimationFrame(step);
			}),
	);
	await page.waitForTimeout(800);
	const stats = await page.evaluate(() => ({ ...(window as any).vimPdf.viewer.stats }));
	add('Fast scroll: longest a page stays blank', stats.maxBlankMs, 100);
	add('Visible pages sharp after scrolling stops', stats.settleMs, 150);

	// Zoom steps (keys) and time to sharp after zooming out stops.
	await page.evaluate(() => ((window as any).vimPdf.keyLatency.length = 0));
	await page.evaluate(() => ((window as any).vimPdf.viewer.stats.settleMs = 0));
	for (let i = 0; i < 8; i++) await page.keyboard.press('-');
	const zlat = await page.evaluate(() => [...(window as any).vimPdf.keyLatency] as number[]);
	add('Each zoom step on screen (p95)', p95(zlat), 16.7);
	// The last commit's settle time overwrites any earlier one.
	await page.waitForTimeout(1500);
	const zstats = await page.evaluate(() => ({ ...(window as any).vimPdf.viewer.stats }));
	add('Visible pages sharp after zooming stops', zstats.settleMs || NaN, 300);

	// Library picker filtering at 5,000 documents, per keystroke.
	const filterMs = await page.evaluate(() => {
		const app = (window as any).vimPdf;
		const items = Array.from({ length: 5000 }, (_, i) => ({
			id: String(i),
			label: `Paper ${i}: on the quick estimation of brown foxes and lazy dogs, volume ${i % 97}`,
			detail: `paper-${i}.pdf · ${i % 400} pages`,
		}));
		app.panel = { kind: 'picker', title: 'bench', placeholder: '', items, onPick() {} };
		const times: number[] = [];
		let q = '';
		for (const ch of 'quick dogs 42') {
			q += ch;
			const t = performance.now();
			app.filterItems(q);
			times.push(performance.now() - t);
		}
		app.panel = { kind: 'none' };
		return Math.max(...times);
	});
	add('Library picker filtering per keystroke, 5,000 documents (max)', filterMs, 16);

	// Start from cache: reload with the library present.
	await page.waitForTimeout(1200);
	await page.reload();
	await page.waitForFunction(() => performance.getEntriesByName('vimpdf:first-sharp').length > 0, null, { timeout: 15_000 });
	const start = await page.evaluate(() => ({
		interactive: performance.getEntriesByName('vimpdf:interactive')[0].startTime,
		sharp: performance.getEntriesByName('vimpdf:first-sharp')[0].startTime,
	}));
	add('App start from cache to interactive', start.interactive, 300);
	add('App start to last document page visible (sharp)', start.sharp, 500);

	// In-document search on the 1,000-page book, once its text is read: time to the first match.
	await page.evaluate((h) => (window as any).vimPdf.openHash(h), await page.evaluate(() => (window as any).vimPdf.docs.find((d: any) => d.fileName === 'book-1000.pdf').hash));
	await expect(page.getByTestId('page')).toHaveText(/\/ 1000$/);
	await page.waitForFunction(() => (window as any).vimPdf.textProgress?.done === true, null, { timeout: 120_000 });
	const searchMs: number[] = [];
	for (const q of ['lazy dog', 'line 17 of page 640.', 'brown fox jumps over']) {
		searchMs.push(
			await page.evaluate(
				(query) =>
					new Promise<number>((resolve) => {
						const app = (window as any).vimPdf;
						performance.clearMeasures('vimpdf:search-first');
						app.search.begin('plain');
						app.search.run(query);
						const poll = () => {
							const m = performance.getEntriesByName('vimpdf:search-first').at(-1);
							if (m) {
								app.search.clear();
								resolve(m.duration);
							} else setTimeout(poll, 2);
						};
						poll();
					}),
				q,
			),
		);
	}
	add('In-document search, first result (1,000 pages, max of 3)', Math.max(...searchMs), 50);

	// Grid of 50+ pages from cached previews: Leader g at 10 columns, until every visible
	// cell shows its page.
	await page.evaluate(() => (window as any).vimPdf.viewer.gotoPage(20));
	await page.waitForFunction(
		() => {
			const v = (window as any).vimPdf.viewer;
			let n = 0;
			for (let p = 0; p < 120; p++) if (v.previews.has(`${v.hash}|p|${p}|0`)) n++;
			return n >= 110;
		},
		null,
		{ timeout: 60_000, polling: 200 },
	);
	const grid = await page.evaluate(
		() =>
			new Promise<{ ms: number; visible: number }>((resolve) => {
				const v = (window as any).vimPdf.viewer;
				const t0 = performance.now();
				v.setGrid(true, 10);
				const check = () => {
					const s = v.visiblePainted();
					if (s.painted === s.visible) resolve({ ms: performance.now() - t0, visible: s.visible });
					else requestAnimationFrame(check);
				};
				requestAnimationFrame(check);
			}),
	);
	expect(grid.visible, 'grid shows at least 50 pages').toBeGreaterThanOrEqual(50);
	add(`Zoom out to a grid of ${grid.visible} pages, all visible (previews cached)`, grid.ms, 300);
	await page.evaluate(() => (window as any).vimPdf.viewer.setGrid(false));

	// Library search across 500 documents: index records written straight into IndexedDB
	// (each document has the query words on 120 of 300 pages, plus filler terms).
	await page.evaluate(
		() =>
			new Promise<void>((resolve, reject) => {
				const req = indexedDB.open('vim-pdf');
				req.onerror = () => reject(req.error);
				req.onsuccess = () => {
					const db = req.result;
					const tx = db.transaction(['documents', 'index'], 'readwrite');
					const docs = tx.objectStore('documents');
					const index = tx.objectStore('index');
					const pages = Uint32Array.from({ length: 120 }, (_, i) => i * 2 + 1);
					const words = ['quick', 'quickly', 'quicker', 'estimation', 'estimate', 'brown', 'fox', 'lazy', 'dog'];
					for (let d = 0; d < 500; d++) {
						const hash = `bench${String(d).padStart(59, '0')}`;
						docs.put({ hash, title: `Bench document ${d}`, fileName: `bench-${d}.pdf`, pageCount: 300, size: 1, added: 0, lastOpened: d, textDone: true });
						for (const term of words) index.put({ hash, term, pages });
						for (let k = 0; k < 40; k++) index.put({ hash, term: `filler${d % 50}x${k}`, pages: pages.subarray(0, 10) });
					}
					tx.oncomplete = () => resolve();
					tx.onerror = () => reject(tx.error);
				};
			}),
	);
	const libMs: number[] = [];
	for (const q of ['quick', 'quick estimation fox', 'brown dog']) {
		libMs.push(
			await page.evaluate(async (query) => {
				const t0 = performance.now();
				await (window as any).vimPdf.text.library(query);
				return performance.now() - t0;
			}, q),
		);
	}
	add('Library search across 500 documents (max of 3)', Math.max(...libMs), 200);

	const mem = await page.evaluate(() => (performance as any).memory?.usedJSHeapSize ?? null);

	// With BENCH_RUNS=N every repetition records its run; the last one judges the best
	// result of each measurement across runs. Noise only ever adds time, so the fastest run
	// is the closest to the true cost (CI runners vary by tens of percent between runs).
	const rep = testInfo.repeatEachIndex;
	const reps = testInfo.project.repeatEach;
	mkdirSync('test-results', { recursive: true });
	const runFile = (i: number) => `test-results/bench-${browserName}-run${i}.json`;
	if (rep === 0) for (let i = 0; i < reps; i++) rmSync(runFile(i), { force: true });
	writeFileSync(runFile(rep), JSON.stringify({ results, jsHeapBytes: mem }));
	console.log(`\n${browserName} run ${rep + 1} of ${reps}:`);
	for (const r of results) console.log(`  ${r.name}: ${r.ms} ms`);
	if (rep < reps - 1) return;

	const runs: Result[][] = [];
	for (let i = 0; i < reps; i++) if (existsSync(runFile(i))) runs.push(JSON.parse(readFileSync(runFile(i), 'utf8')).results);
	const best: Result[] = results.map((r) => {
		const all = runs.map((run) => run.find((x) => x.name === r.name)?.ms).filter((x): x is number => Number.isFinite(x));
		return { ...r, ms: all.length ? Math.min(...all) : NaN };
	});
	writeFileSync(`test-results/bench-${browserName}.json`, JSON.stringify({ browserName, runs: runs.length, results: best, jsHeapBytes: mem }, null, 2));
	console.log(`\n${browserName} performance, best of ${runs.length} run(s) (budget in brackets):`);
	for (const r of best) console.log(`  ${r.ms <= r.budget ? 'ok  ' : 'OVER'} ${r.name}: ${r.ms} ms [≤ ${r.budget}]`);
	if (mem) console.log(`  JS heap: ${(mem / 1024 / 1024).toFixed(0)} MB (canvas and GPU memory not included)`);

	// Regressions against a stored baseline (BENCH_BASELINE=<dir holding bench-<browser>.json>,
	// from an earlier run on the same hardware; BENCH_REGRESSION=warn only reports them).
	// A result regresses when it is more than 10% and more than 3 ms slower: below 3 ms,
	// timer and frame jitter dominate.
	const regressions: string[] = [];
	const baseFile = process.env.BENCH_BASELINE ? join(process.env.BENCH_BASELINE, `bench-${browserName}.json`) : '';
	if (baseFile && existsSync(baseFile)) {
		const base = JSON.parse(readFileSync(baseFile, 'utf8')) as { results: { name: string; ms: number }[] };
		for (const r of best) {
			const b = base.results.find((x) => x.name === r.name);
			if (!b || !(b.ms > 0)) continue;
			const pct = ((r.ms - b.ms) / b.ms) * 100;
			const regressed = !(r.ms <= b.ms * 1.1 || r.ms - b.ms <= 3);
			console.log(`  ${regressed ? 'SLOWER' : 'same  '} ${r.name}: ${b.ms} → ${r.ms} ms (${pct >= 0 ? '+' : ''}${pct.toFixed(0)}%)`);
			if (regressed) {
				regressions.push(`${r.name}: ${b.ms} → ${r.ms} ms`);
				// A GitHub Actions annotation, shown on the run's summary page.
				if (process.env.GITHUB_ACTIONS) console.log(`::warning title=Slower on ${browserName}::${r.name}: ${b.ms} → ${r.ms} ms (+${pct.toFixed(0)}%)`);
			}
		}
	} else if (baseFile) console.log(`  no baseline at ${baseFile}`);

	// Budgets apply to Chrome and Edge; other browsers are measured and reported only.
	if (browserName === 'chromium') {
		const over = best.filter((r) => !(r.ms <= r.budget));
		expect(over, 'budgets exceeded on Chromium').toEqual([]);
		// BENCH_REGRESSION=warn reports regressions without failing: on shared CI runners the
		// same code varies by more than 10% between runs, so there only the budgets fail.
		if (process.env.BENCH_REGRESSION !== 'warn') {
			expect(regressions, 'regressions of more than 10% against the baseline').toEqual([]);
		}
	}
});
