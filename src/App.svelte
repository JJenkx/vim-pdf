<script lang="ts">
	import { onMount } from 'svelte';
	import { useRegisterSW } from 'virtual:pwa-register/svelte';
	import { AppController } from './lib/app.svelte';
	import { parseColor } from './lib/keys/config';
	import ViewerHost from './components/ViewerHost.svelte';
	import StatusBar from './components/StatusBar.svelte';
	import WhichKey from './components/WhichKey.svelte';
	import Picker from './components/Picker.svelte';
	import Prompt from './components/Prompt.svelte';
	import Confirm from './components/Confirm.svelte';
	import ConfigEditor from './components/ConfigEditor.svelte';
	import SafariNotice from './components/SafariNotice.svelte';
	import SearchBar from './components/SearchBar.svelte';
	import Overview from './components/Overview.svelte';

	const app = new AppController();
	// Exposed for end-to-end tests and debugging from the console.
	(window as unknown as { vimPdf: AppController }).vimPdf = app;

	// Updates never activate silently: the new version waits until you choose to reload.
	const { needRefresh, updateServiceWorker } = useRegisterSW({ immediate: true });

	onMount(() => {
		void app.init();
	});

	const bg = $derived(parseColor(app.prefs.custom_background_color));
	const fg = $derived(parseColor(app.prefs.custom_text_color));
	// Fast read fades word endings toward the page's background colour.
	const fade = $derived(
		app.dark ? 'rgb(22 22 22 / 0.6)' : app.custom ? `rgb(${bg.map((c) => Math.round(c * 255)).join(' ')} / 0.6)` : 'rgb(255 255 255 / 0.55)',
	);

	function onDragOver(e: DragEvent) {
		if (e.dataTransfer?.types.includes('Files')) {
			e.preventDefault();
			app.dropping = true;
		}
	}

	function onDrop(e: DragEvent) {
		e.preventDefault();
		app.dropping = false;
		const files = [...(e.dataTransfer?.files ?? [])];
		// Several backup parts can be dropped at once; otherwise the first file opens.
		const backups = files.filter((f) => /\.vimpdf$/i.test(f.name));
		if (backups.length) void app.importBackups(backups);
		else if (files[0]) void app.openFile(files[0]);
	}

	function onPaste(e: ClipboardEvent) {
		const f = e.clipboardData?.files[0];
		if (f && app.panel.kind === 'none') {
			e.preventDefault();
			void app.openFile(f);
		}
	}

	function onPicked(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const f = input.files?.[0];
		input.value = '';
		if (f) void app.openFile(f);
	}
</script>

<svelte:window
	onkeydown={app.onKey}
	ondragover={onDragOver}
	ondragleave={(e) => e.relatedTarget === null && (app.dropping = false)}
	ondrop={onDrop}
	onpaste={onPaste}
	onblur={() => app.saveNow()}
	onpagehide={() => app.saveNow()}
/>
<svelte:document onvisibilitychange={() => document.visibilityState === 'hidden' && app.saveNow()} />

<div
	class={['root', { 'mode-dark': app.dark, 'mode-custom': app.custom, 'no-scrollbar': !app.scrollbar, 'with-status': app.statusbar }]}
	style:--dark-contrast={app.prefs.dark_mode_contrast}
	style:--fade={fade}
>
	<main class={['viewport', { split: app.helper === 'pane' }]}>
		<ViewerHost {app} />
		{#if !app.hash && !app.loading}
			<section class="empty">
				<h1>Vim PDF</h1>
				<p>Keyboard-driven PDF reader. Files are copied into this browser and never leave it.</p>
				<dl>
					<dt><kbd>Space o</kbd></dt>
					<dd>Open a PDF (or drop one here, or paste it)</dd>
					<dt><kbd>Space b</kbd></dt>
					<dd>Library</dd>
					<dt><kbd>:</kbd></dt>
					<dd>Every command and its keys</dd>
					<dt><kbd>Space</kbd></dt>
					<dd>Pause after it to see the leader keys</dd>
				</dl>
				<button type="button" onclick={() => app.requestFile()}>Open a PDF…</button>
				<p class="source">
					Version {__APP_VERSION__} · Free software under the AGPL-3.0 ·
					<a href={__SOURCE_URL__} target="_blank" rel="noopener noreferrer">Source code</a>
				</p>
			</section>
		{/if}
		{#if app.dropping}
			<div class="drop">Drop a PDF to open it</div>
		{/if}
		<Overview {app} />
	</main>
	{#if app.helper === 'pane'}
		<aside class="helper-pane" data-testid="helper-pane" aria-label="Helper: portal destination" {@attach (el) => app.mountHelper(el)}></aside>
	{/if}

	{#if app.statusbar}
		<StatusBar {app} />
	{/if}

	{#if app.pending && app.showWhichKey}
		<WhichKey {app} pending={app.pending} />
	{/if}

	<!-- A panel opened from another (the palette opening a list) starts afresh. -->
	{#key app.panelSeq}
		{#if app.panel.kind === 'picker'}
			<Picker {app} title={app.panel.title} placeholder={app.panel.placeholder} initial={app.panel.selected ?? 0} />
		{:else if app.panel.kind === 'prompt'}
			<Prompt
				{app}
				title={app.panel.title}
				placeholder={app.panel.placeholder}
				input={app.panel.input}
				initial={app.panel.initial}
				onSubmit={app.panel.onSubmit}
			/>
		{:else if app.panel.kind === 'confirm'}
			<Confirm {app} text={app.panel.text} onYes={app.panel.onYes} />
		{:else if app.panel.kind === 'search'}
			<SearchBar {app} kind={app.panel.search} />
		{:else if app.panel.kind === 'config'}
			<ConfigEditor {app} name={app.panel.name} text={app.panel.text} readonly={app.panel.readonly} issues={app.panel.issues} />
		{/if}
	{/key}

	{#if $needRefresh}
		<div class="update" role="status">
			A new version of Vim PDF ({__APP_VERSION__} is running) is ready.
			<button type="button" onclick={() => updateServiceWorker(true)}>Update now</button>
			<button type="button" onclick={() => needRefresh.set(false)}>Later</button>
		</div>
	{/if}

	<SafariNotice onExport={() => app.run('export')} />

	<input class="file-input" type="file" accept="application/pdf,.pdf" onchange={onPicked} {@attach (el) => app.setFileInput(el)} />

	<!-- Custom colour mode: map white to the background colour and black to the text colour. -->
	<svg class="defs" aria-hidden="true" focusable="false">
		<filter id="vp-custom-colors" color-interpolation-filters="sRGB">
			<feColorMatrix
				type="matrix"
				values="0.2126 0.7152 0.0722 0 0  0.2126 0.7152 0.0722 0 0  0.2126 0.7152 0.0722 0 0  0 0 0 1 0"
			/>
			<feComponentTransfer>
				<feFuncR type="table" tableValues="{fg[0]} {bg[0]}" />
				<feFuncG type="table" tableValues="{fg[1]} {bg[1]}" />
				<feFuncB type="table" tableValues="{fg[2]} {bg[2]}" />
			</feComponentTransfer>
		</filter>
	</svg>
</div>

<style>
	.root {
		--statusbar-height: 0px;
		position: relative;
		height: 100%;
	}
	.root.with-status {
		--statusbar-height: 24px;
	}
	.viewport {
		position: absolute;
		inset: 0 0 var(--statusbar-height) 0;
	}
	.viewport.split {
		right: 40%;
	}
	.helper-pane {
		position: absolute;
		top: 0;
		right: 0;
		bottom: var(--statusbar-height);
		width: 40%;
		overflow: hidden;
		background: var(--panel);
		border-left: 1px solid var(--border);
	}
	.empty {
		position: absolute;
		inset: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 0.5rem;
		color: var(--muted);
		pointer-events: none;
	}
	.empty .source {
		margin-top: 2rem;
		font-size: 0.8rem;
		opacity: 0.7;
	}
	.empty .source a {
		color: inherit;
	}
	.empty h1 {
		margin: 0;
		color: var(--fg);
		font: 600 28px var(--mono);
	}
	.empty dl {
		display: grid;
		grid-template-columns: auto auto;
		gap: 0.3rem 1rem;
		margin: 1rem 0;
	}
	.empty dt {
		text-align: right;
	}
	.empty dd {
		margin: 0;
	}
	.empty kbd {
		font: 13px var(--mono);
		color: var(--accent);
	}
	.empty button {
		pointer-events: auto;
		padding: 0.45rem 1rem;
		background: var(--panel-2);
		color: var(--fg);
		border: 1px solid var(--border);
		border-radius: 5px;
		font: inherit;
		cursor: pointer;
	}
	.drop {
		position: absolute;
		inset: 1rem;
		display: flex;
		align-items: center;
		justify-content: center;
		border: 2px dashed var(--accent);
		border-radius: 12px;
		background: rgb(30 30 30 / 0.8);
		font-size: 20px;
		pointer-events: none;
		z-index: 30;
	}
	.update {
		position: absolute;
		right: 1rem;
		bottom: calc(var(--statusbar-height) + 1rem);
		display: flex;
		gap: 0.6rem;
		align-items: center;
		padding: 0.6rem 0.8rem;
		background: var(--panel);
		border: 1px solid var(--accent);
		border-radius: 8px;
		z-index: 25;
	}
	.update button {
		padding: 0.25rem 0.7rem;
		background: var(--panel-2);
		color: var(--fg);
		border: 1px solid var(--border);
		border-radius: 5px;
		font: inherit;
		cursor: pointer;
	}
	.file-input {
		display: none;
	}
	.defs {
		position: absolute;
		width: 0;
		height: 0;
	}
</style>
