<script lang="ts">
	import type { AppController } from '../lib/app.svelte';
	import type { SearchKind } from '../lib/features/search.svelte';

	let { app, kind }: { app: AppController; kind: SearchKind } = $props();

	let value = $state('');

	const label = $derived(kind === 'regex' ? 'Regex' : kind === 'chapter' ? 'In chapter' : 'Search');
	const scope = $derived(
		kind === 'chapter' && app.search.scope ? `pages ${app.search.scope[0] + 1}–${app.search.scope[1] + 1}` : '',
	);
	const reading = $derived(
		!app.search.complete && app.textProgress && !app.textProgress.done
			? `text of ${app.textProgress.known}/${app.textProgress.total} pages read`
			: '',
	);

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			app.search.abort();
			app.closePanel();
		} else if (e.key === 'Enter') {
			app.search.commit();
			app.closePanel();
		} else return;
		e.preventDefault();
		e.stopPropagation();
	}
</script>

<div class="searchbar" role="search">
	<label>
		<span class="kind">{label}</span>
		<input
			type="text"
			placeholder={kind === 'regex' ? 'Regular expression (capital letter: match case)' : 'Text (capital letter: match case)'}
			bind:value
			oninput={() => app.search.run(value)}
			onkeydown={onKeydown}
			autocomplete="off"
			spellcheck="false"
			aria-label={label}
			{@attach (el) => el.focus()}
		/>
	</label>
	<span class={['status', { error: !!app.search.error }]} data-testid="search-status">{app.search.status}</span>
	{#if scope}<span class="info">{scope}</span>{/if}
	{#if reading}<span class="info">{reading}</span>{/if}
</div>

<style>
	.searchbar {
		position: absolute;
		left: 0;
		right: 0;
		bottom: var(--statusbar-height, 0px);
		display: flex;
		gap: 0.75rem;
		align-items: center;
		padding: 0.35rem 0.75rem;
		background: var(--panel-2);
		border-top: 1px solid var(--border);
		font: 13px var(--mono);
		z-index: 15;
	}
	label {
		flex: 1;
		display: flex;
		gap: 0.5rem;
		align-items: center;
	}
	.kind {
		color: var(--accent);
	}
	input {
		flex: 1;
		padding: 0.3rem 0.5rem;
		background: var(--bg);
		color: var(--fg);
		border: 1px solid var(--accent);
		border-radius: 4px;
		font: 14px var(--mono);
		outline: none;
	}
	.status {
		min-width: 6ch;
		color: var(--fg);
	}
	.error {
		color: var(--danger);
	}
	.info {
		color: var(--muted);
	}
</style>
