<script lang="ts">
	import type { AppController, PickItem } from '../lib/app.svelte';

	let { app, title, placeholder, initial = 0 }: { app: AppController; title: string; placeholder: string; initial?: number } =
		$props();

	let query = $state('');
	// svelte-ignore state_referenced_locally
	let selected = $state(initial);
	const items: PickItem[] = $derived(app.filterItems(query));

	const note = $derived(app.panel.kind === 'picker' ? (app.panel.note ?? '') : '');

	function onInput() {
		selected = 0;
		if (app.panel.kind === 'picker') app.panel.onQuery?.(query);
	}

	function move(d: number) {
		if (!items.length) return;
		selected = (selected + d + items.length) % items.length;
	}

	function onKeydown(e: KeyboardEvent) {
		const k = e.key;
		const ctrl = e.ctrlKey || e.metaKey;
		if (k === 'Escape') app.closePanel();
		else if (k === 'ArrowDown' || (ctrl && (k === 'n' || k === 'j'))) move(1);
		else if (k === 'ArrowUp' || (ctrl && (k === 'p' || k === 'k'))) move(-1);
		else if (k === 'PageDown') move(10);
		else if (k === 'PageUp') move(-10);
		else if (k === 'Enter') {
			const it = items[selected];
			if (it) app.pick(it);
		} else return;
		e.preventDefault();
		e.stopPropagation();
	}

	function focusInput(el: HTMLInputElement) {
		el.focus();
	}

	function keepVisible(index: number) {
		return (el: HTMLElement) => {
			if (index === selected) el.scrollIntoView({ block: 'nearest' });
		};
	}
</script>

<div class="overlay" role="presentation" onmousedown={(e) => e.target === e.currentTarget && app.closePanel()}>
	<div class="picker" role="dialog" aria-label={title}>
		<div class="title">{title}</div>
		<input
			type="text"
			{placeholder}
			bind:value={query}
			oninput={onInput}
			onkeydown={onKeydown}
			spellcheck="false"
			autocomplete="off"
			role="combobox"
			aria-expanded="true"
			aria-controls="picker-list"
			aria-activedescendant={items[selected] ? `pick-${selected}` : undefined}
			aria-label={placeholder}
			{@attach focusInput}
		/>
		<ul role="listbox" id="picker-list">
			{#each items as it, i (it.id)}
				<!-- svelte-ignore a11y_click_events_have_key_events (keyboard selection goes through the combobox input) -->
				<li
					id="pick-{i}"
					role="option"
					aria-selected={i === selected}
					class={{ selected: i === selected }}
					style:padding-left={it.indent ? `${0.75 + it.indent * 1.1}rem` : undefined}
					onmousemove={() => (selected = i)}
					onclick={() => app.pick(it)}
					{@attach keepVisible(i)}
				>
					<span class="label">{it.label}</span>
					{#if it.detail}<span class="detail">{it.detail}</span>{/if}
					{#if it.hint}<span class="hint">{it.hint}</span>{/if}
				</li>
			{:else}
				<li class="empty">{app.panel.kind === 'picker' && app.panel.remote && !query.trim() ? 'Type to search' : 'No matches'}</li>
			{/each}
		</ul>
		{#if note}<div class="note" data-testid="picker-note">{note}</div>{/if}
	</div>
</div>

<style>
	.overlay {
		position: absolute;
		inset: 0;
		background: rgb(0 0 0 / 0.35);
		display: flex;
		justify-content: center;
		align-items: flex-start;
		padding-top: 10vh;
		z-index: 20;
	}
	.picker {
		width: min(720px, 92vw);
		max-height: 70vh;
		display: flex;
		flex-direction: column;
		background: var(--panel);
		border: 1px solid var(--border);
		border-radius: 8px;
		box-shadow: 0 12px 40px rgb(0 0 0 / 0.5);
		overflow: hidden;
	}
	.title {
		padding: 0.5rem 0.75rem 0;
		color: var(--muted);
		font-size: 12px;
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}
	input {
		margin: 0.5rem 0.75rem;
		padding: 0.5rem 0.6rem;
		background: var(--bg);
		color: var(--fg);
		border: 1px solid var(--border);
		border-radius: 5px;
		font: inherit;
		outline: none;
	}
	input:focus {
		border-color: var(--accent);
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0 0 0.4rem;
		overflow-y: auto;
	}
	li {
		display: flex;
		gap: 0.75rem;
		align-items: baseline;
		padding: 0.3rem 0.75rem;
		cursor: pointer;
		white-space: nowrap;
	}
	li.selected {
		background: var(--panel-2);
		box-shadow: inset 3px 0 0 var(--accent);
	}
	.label {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.detail {
		color: var(--muted);
		font-size: 12px;
		overflow: hidden;
		text-overflow: ellipsis;
		flex: 1;
	}
	.hint {
		margin-left: auto;
		color: var(--muted);
		font: 12px var(--mono);
	}
	.empty {
		color: var(--muted);
		cursor: default;
	}
	.note {
		padding: 0.35rem 0.75rem;
		border-top: 1px solid var(--border);
		color: var(--muted);
		font-size: 12px;
	}
</style>
