<script lang="ts">
	import type { AppController } from '../lib/app.svelte';
	import { formatKeys } from '../lib/keys/keyspec';

	let { app }: { app: AppController } = $props();

	const typed = $derived(app.pending ? (app.pending.count ?? '') + formatKeys(app.pending.keys) : '');
	const modes = $derived(
		[app.presentation && 'presentation', app.dark && 'dark', app.custom && 'custom'].filter(Boolean).join(' · '),
	);
</script>

<footer class="status">
	<span class="title" title={app.title}>{app.title || 'Vim PDF'}</span>
	<span class="message" role="status" aria-live="polite">{app.message}</span>
	{#if typed}<span class="typed">{typed}</span>{/if}
	{#if modes}<span class="modes">{modes}</span>{/if}
	{#if app.grid}<span class="modes">grid</span>{/if}
	{#if app.fastread}<span class="modes">fast read</span>{/if}
	{#if app.hints.active}
		<span class="typed" data-testid="hint-mode">{app.hints.title}{app.hints.typed ? `: ${app.hints.typed}` : ''}</span>
	{/if}
	{#if app.portalSource}<span class="typed" data-testid="portal-pending">portal from page {app.portalSource.position.page + 1} →</span>{/if}
	{#if app.search.query && app.panel.kind !== 'search'}
		<span class="search" data-testid="search-count">/{app.search.query} {app.search.status}</span>
	{/if}
	{#if app.pageCount}
		<span class="page" data-testid="page">{app.page + 1} / {app.pageCount}</span>
		<span class="zoom" data-testid="zoom">{Math.round(app.zoom * 100)}%</span>
	{/if}
</footer>

<style>
	.status {
		position: absolute;
		left: 0;
		right: 0;
		bottom: 0;
		height: var(--statusbar-height);
		display: flex;
		gap: 1rem;
		align-items: center;
		padding: 0 0.75rem;
		background: var(--panel);
		border-top: 1px solid var(--border);
		font: 12px var(--mono);
		white-space: nowrap;
		z-index: 10;
	}
	.title {
		max-width: 35%;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.message {
		flex: 1;
		overflow: hidden;
		text-overflow: ellipsis;
		color: var(--warn);
	}
	.typed,
	.search {
		color: var(--accent);
	}
	.search {
		max-width: 30%;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.modes,
	.zoom {
		color: var(--muted);
	}
</style>
