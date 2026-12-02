# Vim PDF

A keyboard-driven PDF reader that runs entirely in the browser and installs as an app.
It follows [Sioyek](https://sioyek.info)'s reading model and key names, renders with
[MuPDF](https://mupdf.com) compiled to WebAssembly, and keeps every file on your machine.

- **Fast.** Pages render in a pool of workers and appear progressively: a small preview first,
  then the page sharp at your zoom, then tiles when zoomed in. Previews are cached, so
  reopening a book never shows a blank page.
- **Keyboard first.** Vim-style motions, counts, marks, a jump history, and a command palette.
  Space is the leader key: pause after it and a popup lists what comes next.
- **Private.** PDFs are copied into the browser's private storage and never leave it. A strict
  Content Security Policy stops the app, and every worker it starts, from contacting any
  server except to load its own files.
- **Offline.** After the first visit it works with no network.

## Using it

Open a PDF with **Space o** or by dropping it on the window (in Chromium you can also paste it). Once installed
(Chromium: the install icon in the address bar), the app can be your default PDF handler:
right-click a PDF → Open with → Vim PDF. Every PDF you open joins the library (**Space b**)
and reopens where you left off.

| Keys | Action |
| --- | --- |
| `j` `k`, `h` `l`, arrows | Scroll |
| `Ctrl-d` `Ctrl-u`, `PageDown` `PageUp`, `Shift-Space` | Down or up one screen |
| `Ctrl-PageDown` `Ctrl-PageUp` | Next or previous page |
| `gg` `G`, `42gg` | First page, last page, page 42 |
| `Home` | Type a page number |
| `t`, `gc` `gC` | Table of contents, next or previous chapter |
| `m a`, `` ` a `` | Set and jump to a mark (capital letters work across documents) |
| `Backspace` `Shift-Backspace` | Back and forward through the jump history |
| `+` `-` `=` | Zoom in, zoom out, fit width |
| `F9` / `F10` | Fit width / fit the text (margins trimmed) |
| `^` `$` | Align with the text's left or right edge |
| `r` `R` | Rotate |
| `F8`, `F5`, `F11` | Dark mode, presentation mode, full screen |
| `:` | Every command, with its keys; a number goes to that page |
| `Space o`, `Space b`, `Space Space` | Open a file, library, previous document |
| `Space 1`…`Space 9` | Recently opened documents |
| `Space ,`, `Space x` | Edit your key bindings, close the document |

Key bindings come from Sioyek's `keys.config`, then the app's changes
(`src/lib/keys/overrides.config`), then yours (**Space ,**). Sioyek configs mostly work as they
are; the editor points out unknown commands and duplicate keys before saving. Preferences
(dark-mode contrast, custom colours, scroll amounts, the leader key, the key popup delay) are
edited the same way from the command palette (`prefs_user`).

### Safari

Safari deletes a website's storage, this app's library included, after seven days without a
visit. The app warns about this on first run and keeps a banner in Safari tabs. Adding it to
the Dock makes deletion less likely but not impossible.

## Status

This is the end of phase 2 of the development plan: a usable daily reader. Commands planned for
later phases appear dimmed in the palette and the key popup, marked with their phase:

- **3:** text selection and copying, search in the document and across the library,
  highlights, bookmarks, and a grid of pages when zoomed out
- **4:** portals, smart jump, reference previews and keyboard hints
- **5:** export and import, macros, embedding annotations in a downloaded copy

## Development

Requires Node.js 20.19 or later (CI uses 24).

```sh
npm ci
npm run fixtures     # generate the test PDFs in tests/fixtures/
npm run dev          # development server (the security policy is relaxed for hot reload)
npm run build        # production build in dist/, then the bundle privacy check
npm run lint && npm run check && npm test
npx playwright test  # end-to-end tests against the production build
```

End-to-end options:

- `HEADED=1` shows the browser windows.
- `CHROMIUM_PATH=/usr/bin/chromium` uses a system Chromium.
- `WEBKIT=1` adds WebKit.
- `VITE_BASE=/vim-pdf/` tests a build served from a sub-path, as on GitHub Pages; build with the same variable.
- `BENCH=1` runs the performance budgets, which fail on Chromium only. With `BENCH_RUNS=3` it runs three times and judges the best result of each measurement, as CI does. Add `BENCH_BASELINE=<dir>` to also fail on a regression of more than 10% against an earlier run's `bench-*.json` (on the same hardware). `BENCH_REGRESSION=warn` reports regressions without failing; CI uses it, because shared runners vary by more than 10% between runs of the same code.
- `REAL_BOOKS='/a.pdf|/b.pdf'` opens real files in the browser.
- `CORPUS=<dir>` runs `npx vitest run tests/corpus`, which opens and renders a random sample of a folder of PDFs (`CORPUS_SAMPLE`, `CORPUS_SEED`). Files are only read.

`tests/unit/conformance.test.ts` compares the engine's output with known-good results in
`tests/conformance/golden.json`. After an engine upgrade, check the changes and regenerate them
with `UPDATE_GOLDEN=1`.

### How it's put together

- `src/lib/engine/`: the engine interface and its MuPDF adapter, the only code that imports
  MuPDF.
- `src/lib/workers/`: the render workers and the hashing worker, plus the pool that schedules
  renders by priority. Workers are started from blob: URLs, so they inherit the page's
  security policy.
- `src/lib/viewer/`: page layout, the three render tiers, the bitmap cache and the scroll and
  zoom handling.
- `src/lib/keys/`: key parsing, the config merge and the key engine (counts, sequences, marks).
- `src/lib/storage/`: storage. The browser's private file system (OPFS) holds the PDFs and
  preview images. IndexedDB holds everything else, keyed by each file's SHA-256.
- `src/lib/app.svelte.ts`: the app state and the commands. The UI is Svelte 5.

CI (`.github/workflows/ci.yml`) runs all of the above on every push and pull request. Pushing a
`v*` tag publishes to GitHub Pages (`deploy.yml`; in the repository settings, set Pages to
deploy from GitHub Actions).

## Licence

AGPL-3.0-or-later, because MuPDF is AGPL. See [LICENSE](LICENSE). The default key bindings
are Sioyek's `keys.config` (GPLv3), included unmodified in `third_party/sioyek/`. Other
components and their licences are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
