# Third-party notices

Vim PDF is licensed under the GNU Affero General Public License v3.0 or later
(see `LICENSE`). It bundles or derives from the following works.

## MuPDF / mupdf.js

- Copyright (C) 2004-2026 Artifex Software, Inc.
- License: GNU AGPL v3.0 or later
- Source: https://mupdf.com/ , https://www.npmjs.com/package/mupdf
- Use: PDF rendering and text extraction, compiled to WebAssembly and bundled
  unmodified into the built app. Its licence is why this project is AGPL.

## Sioyek default key bindings

- File: `third_party/sioyek/keys.config`, copied unmodified from
  https://github.com/ahrm/sioyek (`pdf_viewer/keys.config`, commit `a4ce95fd9688`).
- Copyright (C) Ali Mostafavi and Sioyek contributors
- License: GNU GPL v3 (`third_party/sioyek/LICENSE`). GPLv3 section 13 permits
  combining it with AGPLv3 code.
- Use: loaded as the default key map. The app's own overrides live in
  `src/lib/keys/overrides.config`. Command names follow Sioyek's command reference.
  This project is not affiliated with or endorsed by Sioyek.

## client-zip

- Copyright 2020 David Junger
- License: MIT — https://github.com/Touffy/client-zip
- Use: writing backup files (.vimpdf zips) as a stream.

## hash-wasm

- Copyright (c) 2020 Dani Biró
- License: MIT — https://github.com/Daninet/hash-wasm
- Use: streaming SHA-256 of opened files.

## idb

- Copyright (c) 2016, Jake Archibald
- License: ISC — https://github.com/jakearchibald/idb
- Use: IndexedDB wrapper.

## Svelte

- Copyright (c) 2016-2026 Svelte Contributors
- License: MIT — https://github.com/sveltejs/svelte
- Use: compiled into the app's interface code.

## Workbox (via vite-plugin-pwa)

- Copyright Google LLC
- License: MIT — https://github.com/GoogleChrome/workbox
- Use: the generated service worker that caches the app's own files.

Build-only tools (Vite, TypeScript, ESLint, Vitest, Playwright) are not shipped.
