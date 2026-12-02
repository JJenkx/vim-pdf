<script lang="ts">
	import type { AppController } from '../lib/app.svelte';
	import type { ConfigIssue } from '../lib/keys/config';
	import { chooseSaveTarget } from '../lib/save-file';

	let { app, name, text, readonly, issues }: { app: AppController; name: string; text: string; readonly: boolean; issues: ConfigIssue[] } =
		$props();

	// svelte-ignore state_referenced_locally
	let value = $state(text);
	let saving = $state(false);

	async function save() {
		if (readonly || saving) return;
		saving = true;
		await app.saveConfig(name, value);
		saving = false;
	}

	/** Load a file into the editor (saved only with Save). */
	function importFile() {
		const input = document.createElement('input');
		input.type = 'file';
		input.accept = name.endsWith('.js') ? '.js,text/javascript' : '.config,.txt,text/plain';
		input.onchange = async () => {
			const f = input.files?.[0];
			if (f) value = await f.text();
		};
		input.click();
	}

	async function exportFile() {
		const js = name.endsWith('.js');
		const target = await chooseSaveTarget(name, js ? 'JavaScript' : 'Config file', js ? 'text/javascript' : 'text/plain', js ? '.js' : '.config');
		await target?.write(new Blob([value], { type: 'text/plain' }));
	}

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') app.closePanel();
		else if ((e.ctrlKey || e.metaKey) && e.key === 's') void save();
		else return;
		e.preventDefault();
		e.stopPropagation();
	}
</script>

<div class="overlay" role="presentation">
	<div class="editor" role="dialog" aria-label={name}>
		<header>
			<span class="name">{name}</span>
			<span class="keys">{readonly ? 'Read only · Esc closes' : 'Ctrl-S saves · Esc cancels'}</span>
		</header>
		<textarea bind:value {readonly} spellcheck="false" onkeydown={onKeydown} aria-label={name} {@attach (el) => el.focus()}></textarea>
		{#if issues.length}
			<ul class="issues" aria-live="polite">
				{#each issues as is (is.line + is.message)}
					<li>{is.line ? `Line ${is.line}: ` : ''}{is.message}</li>
				{/each}
			</ul>
		{/if}
		{#if !readonly}
			<footer>
				<button type="button" class="left" onclick={importFile}>Import…</button>
				<button type="button" onclick={exportFile}>Export…</button>
				<button type="button" onclick={() => app.closePanel()}>Cancel</button>
				<button type="button" class="primary" onclick={save} disabled={saving}>Save</button>
			</footer>
		{/if}
	</div>
</div>

<style>
	.overlay {
		position: absolute;
		inset: 0;
		display: flex;
		justify-content: center;
		align-items: center;
		background: rgb(0 0 0 / 0.45);
		z-index: 20;
	}
	.editor {
		width: min(900px, 94vw);
		height: min(720px, 88vh);
		display: flex;
		flex-direction: column;
		background: var(--panel);
		border: 1px solid var(--border);
		border-radius: 8px;
		overflow: hidden;
	}
	header,
	footer {
		display: flex;
		gap: 0.75rem;
		align-items: center;
		padding: 0.5rem 0.75rem;
	}
	footer {
		justify-content: flex-end;
		border-top: 1px solid var(--border);
	}
	footer .left {
		margin-right: auto;
	}
	.name {
		font-family: var(--mono);
	}
	.keys {
		margin-left: auto;
		color: var(--muted);
		font-size: 12px;
	}
	textarea {
		flex: 1;
		margin: 0;
		padding: 0.6rem 0.75rem;
		background: var(--bg);
		color: var(--fg);
		border: none;
		border-top: 1px solid var(--border);
		font: 13px/1.5 var(--mono);
		resize: none;
		outline: none;
		tab-size: 4;
	}
	.issues {
		margin: 0;
		padding: 0.5rem 0.75rem 0.5rem 2rem;
		max-height: 8rem;
		overflow: auto;
		color: var(--danger);
		border-top: 1px solid var(--border);
		font-size: 13px;
	}
	button {
		padding: 0.35rem 0.9rem;
		background: var(--panel-2);
		color: var(--fg);
		border: 1px solid var(--border);
		border-radius: 5px;
		font: inherit;
		cursor: pointer;
	}
	.primary {
		border-color: var(--accent);
	}
</style>
