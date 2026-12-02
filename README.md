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
| `/` `Ctrl-f`, `n` `N`, `Space s` | Search the document, next or previous match, search the whole library |
| Drag, `v`, `Ctrl-c` | Select text with the mouse or with keyboard hints, copy it |
| `h a`…`h z`, `dh`, `gh` `gH` | Highlight the selection (26 types, each its own colour), delete, list (this document or all) |
| `b`, `db`, `gb` `gB` | Bookmark, delete, list |
| `Space g` | Grid of pages (also on zooming out far) |
| `f`, click | Follow a link, by keyboard hints or the mouse |
| `l`, `Ctrl-]`, `F`, middle click | Preview the reference, figure or equation under the cursor; jump to it; by hints |
| `p` `p`, `gp` `Tab`, `P`, `dp` | Make a portal (here → there), go through it, edit it, delete it |
| `Space h`, `Space w` | Helper pane showing the nearest portal's destination; pop it out into its own window |
| `s` + letter | Search the web for the selection (`search_url_` + letter in preferences) |
| `Space e`, `Space i` | Export a backup, import one |

Key bindings come from Sioyek's `keys.config`, then the app's changes
(`src/lib/keys/overrides.config`), then yours (**Space ,**). Sioyek configs mostly work as they
are; the editor points out unknown commands and duplicate keys before saving. Preferences
(dark-mode contrast, custom colours, scroll amounts, the leader key, the key popup delay) are
edited the same way from the command palette (`prefs_user`).

### Backups and other machines

**Space e** saves a `.vimpdf` backup: your highlights, bookmarks, portals, marks, history and
settings, and optionally the PDFs themselves. In Chromium you choose where it goes and it is
written as it is made; Firefox and Safari save it as a download, split into files of up to 500 MB
when the PDFs are included. **Space i** (or dropping the files on the window) imports one or
several. Importing merges rather than replaces: for each item the most recent edit wins, and
something you deleted after the backup was made stays deleted. A document imported without
its PDF is listed as missing until you open the file once.

`embed_annotations` downloads a copy of the open PDF with its highlights and bookmarks written
in as standard PDF annotations, for other readers.

### Macros

`macros_user` opens `macros.js`, where `macro(name, description, fn)` adds a command
`macro_<name>` that you can bind in your key config or run from the palette (`execute` lists
them). A macro gets the document, page and selection and can move, run commands, copy and
show messages. Macros run in a sandboxed worker with no network or storage and at most ten
seconds per run.

### Safari

Safari deletes a website's storage, this app's library included, after seven days without a
visit. The app warns about this on first run and keeps a banner, with an export button, in
Safari tabs. Adding it to the Dock makes deletion less likely but not impossible; export
regularly (the app reminds you after three days without a backup in Safari, seven elsewhere).
If the library comes up empty after being used, it offers to import a backup.

## Status

Every phase of the development plan is built: the reader (phases 1 and 2); text, search,
highlights, bookmarks and the page grid (3); portals, smart jump, reference previews and
keyboard hints (4); and backups, macros, annotated copies and web search (5).

A few Sioyek commands have no browser equivalent (several windows, SyncTeX, the ruler, the
embedded file browser); they are listed in the palette as not available.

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
  preview images. IndexedDB holds everything else, keyed by each file's SHA-256, including
  the library's word index (one record per document and word) and deletion records that
  keep imports from bringing back what you deleted.
- `src/lib/text/` and `src/lib/workers/text.worker.ts`: page text, extracted in a worker from
  the reading position outward; search, reference detection for smart jump.
- `src/lib/features/`: selection, highlights and bookmarks, hints, smart jump, portals and the
  helper view.
- `src/lib/backup/`: export (a zip written with client-zip) and import (its own zip reader,
  Zip64 included) with the merge rules.
- `src/lib/macros/`: the macro sandbox, loaded only when there are macros.
- `src/lib/app.svelte.ts`: the app state and the commands. The UI is Svelte 5.

CI (`.github/workflows/ci.yml`) runs all of the above on every push and pull request. Pushing a
`v*` tag publishes to GitHub Pages (`deploy.yml`; in the repository settings, set Pages to
deploy from GitHub Actions).

## Licence

AGPL-3.0-or-later, because MuPDF is AGPL. See [LICENSE](LICENSE). The default key bindings
are Sioyek's `keys.config` (GPLv3), included unmodified in `third_party/sioyek/`. Other
components and their licences are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
