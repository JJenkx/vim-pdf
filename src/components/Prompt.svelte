<script lang="ts">
	import type { AppController } from '../lib/app.svelte';

	let {
		app,
		title,
		placeholder,
		input,
		initial = '',
		onSubmit,
	}: {
		app: AppController;
		title: string;
		placeholder: string;
		input: 'text' | 'number' | 'password';
		initial?: string;
		onSubmit: (v: string) => void;
	} = $props();

	// The initial value seeds the field once; typing owns it after that.
	// svelte-ignore state_referenced_locally
	let value = $state(initial);

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') app.closePanel();
		else if (e.key === 'Enter') onSubmit(value);
		else return;
		e.preventDefault();
		e.stopPropagation();
	}
</script>

<div class="overlay" role="presentation" onmousedown={(e) => e.target === e.currentTarget && app.closePanel()}>
	<div class="prompt" role="dialog" aria-label={title}>
		<label>
			<span>{title}</span>
			<input
				type={input}
				inputmode={input === 'number' ? 'numeric' : undefined}
				{placeholder}
				bind:value
				onkeydown={onKeydown}
				autocomplete="off"
				{@attach (el) => {
					el.focus();
					el.select();
				}}
			/>
		</label>
	</div>
</div>

<style>
	.overlay {
		position: absolute;
		inset: 0;
		display: flex;
		justify-content: center;
		align-items: flex-start;
		padding-top: 20vh;
		background: rgb(0 0 0 / 0.35);
		z-index: 20;
	}
	.prompt {
		width: min(420px, 92vw);
		padding: 0.75rem;
		background: var(--panel);
		border: 1px solid var(--border);
		border-radius: 8px;
		box-shadow: 0 12px 40px rgb(0 0 0 / 0.5);
	}
	label {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		color: var(--muted);
		font-size: 13px;
	}
	input {
		padding: 0.5rem 0.6rem;
		background: var(--bg);
		color: var(--fg);
		border: 1px solid var(--accent);
		border-radius: 5px;
		font: 15px var(--sans);
		outline: none;
	}
</style>
