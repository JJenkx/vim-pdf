<script lang="ts">
	import type { AppController } from '../lib/app.svelte';

	let { app, text, onYes }: { app: AppController; text: string; onYes: () => void } = $props();

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'y' || e.key === 'Y') onYes();
		else if (e.key === 'n' || e.key === 'N' || e.key === 'Escape') app.closePanel();
		else return;
		e.preventDefault();
		e.stopPropagation();
	}
</script>

<div class="overlay" role="presentation">
	<div class="confirm" role="alertdialog" aria-label="Confirm" tabindex="-1" onkeydown={onKeydown} {@attach (el) => el.focus()}>
		<p>{text}</p>
		<div class="buttons">
			<button type="button" class="danger" onclick={onYes}><kbd>y</kbd> Yes</button>
			<button type="button" onclick={() => app.closePanel()}><kbd>n</kbd> No</button>
		</div>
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
		background: rgb(0 0 0 / 0.45);
		z-index: 20;
	}
	.confirm {
		width: min(460px, 92vw);
		padding: 1rem;
		background: var(--panel);
		border: 1px solid var(--border);
		border-radius: 8px;
		outline: none;
	}
	p {
		margin: 0 0 1rem;
	}
	.buttons {
		display: flex;
		gap: 0.5rem;
		justify-content: flex-end;
	}
	button {
		padding: 0.35rem 0.8rem;
		background: var(--panel-2);
		color: var(--fg);
		border: 1px solid var(--border);
		border-radius: 5px;
		font: inherit;
		cursor: pointer;
	}
	.danger {
		border-color: var(--danger);
	}
	kbd {
		font: 12px var(--mono);
		color: var(--muted);
	}
</style>
