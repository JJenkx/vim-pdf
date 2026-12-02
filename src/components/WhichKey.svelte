<script lang="ts">
	import type { AppController } from '../lib/app.svelte';
	import { COMMANDS } from '../lib/commands/registry';
	import type { PendingState } from '../lib/keys/engine';
	import { formatKeys, formatToken } from '../lib/keys/keyspec';

	let { app, pending }: { app: AppController; pending: PendingState } = $props();

	const GROUPS: Record<string, string> = {
		leader: '+app',
		g: '+go to',
		d: '+delete',
		c: '+chapter',
		'g n': '+next highlight',
		'g N': '+previous highlight',
	};

	interface Row {
		key: string;
		label: string;
		group: boolean;
		note?: string;
	}

	function labelFor(command: string): string {
		const m = /^open_recent_(\d)$/.exec(command);
		if (m) {
			const d = app.recent[Number(m[1]) - 1];
			return d ? d.title || d.fileName : '(no document)';
		}
		if (command === 'open_last_document') {
			const d = app.recent[0];
			return d ? `Previous: ${d.title || d.fileName}` : 'Previous document';
		}
		return COMMANDS[command]?.desc ?? command;
	}

	const rows: Row[] = $derived.by(() => {
		if (pending.symbolFor === 'set_mark' || pending.symbolFor === 'goto_mark') {
			return app.marks
				.map((m) => ({
					key: m.letter,
					label: `page ${m.position.page + 1}${m.doc !== app.hash ? ` · ${app.docs.find((d) => d.hash === m.doc)?.title ?? 'other document'}` : ''}`,
					group: false,
					note: pending.symbolFor === 'set_mark' ? 'in use' : undefined,
				}))
				.sort((a, b) => a.key.localeCompare(b.key));
		}
		const prefix = pending.keys.map((k) => formatToken(k)).join(' ');
		return pending.next
			.map((n) => {
				const path = prefix ? `${prefix} ${formatToken(n.key)}` : formatToken(n.key);
				const groupName = GROUPS[pending.keys.concat(n.key).join(' ')] ?? GROUPS[path];
				if (n.group && !n.binding) return { key: formatToken(n.key), label: groupName ?? `+${n.size} commands`, group: true };
				const cmds = n.binding!.commands;
				const label = cmds.length > 1 ? cmds.map(labelFor).join(', then ') : labelFor(cmds[0]);
				return { key: formatToken(n.key), label: n.group ? `${label} (or more keys)` : label, group: n.group };
			})
			.sort((a, b) => a.key.localeCompare(b.key, undefined, { sensitivity: 'case' }));
	});

	const typed = $derived(
		(pending.count ? `${pending.count} ` : '') + formatKeys(pending.keys) + (pending.symbolFor ? ` (${pending.symbolFor}: type a letter)` : ''),
	);
</script>

<div class="which-key" role="status" aria-live="polite">
	{#if rows.length}
		<ul>
			{#each rows as r (r.key)}
				<li class={{ group: r.group }}>
					<kbd>{r.key}</kbd>
					<span class="label">{r.label}</span>
					{#if r.note}<span class="note">{r.note}</span>{/if}
				</li>
			{/each}
		</ul>
	{:else if pending.symbolFor}
		<p class="hint">
			{pending.symbolFor === 'set_mark'
				? 'No marks yet. Lowercase letters mark this document; uppercase letters are global.'
				: 'No marks set.'}
		</p>
	{/if}
	<div class="typed"><kbd>{typed}</kbd> <span>Backspace: up · Esc: cancel</span></div>
</div>

<style>
	.which-key {
		position: absolute;
		left: 0;
		right: 0;
		bottom: var(--statusbar-height, 0px);
		max-height: 45vh;
		overflow: auto;
		padding: 0.6rem 0.9rem 0.4rem;
		background: rgb(30 30 30 / 0.96);
		border-top: 1px solid var(--border);
		z-index: 15;
		font-size: 13px;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
		gap: 0.15rem 1.5rem;
	}
	li {
		display: flex;
		gap: 0.6rem;
		align-items: baseline;
		min-width: 0;
	}
	kbd {
		font: 13px var(--mono);
		color: var(--accent);
		min-width: 2.5rem;
	}
	.group .label {
		color: var(--warn);
	}
	.label {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.note {
		color: var(--muted);
		font-size: 11px;
	}
	.hint {
		margin: 0;
		color: var(--muted);
	}
	.typed {
		margin-top: 0.4rem;
		color: var(--muted);
		font-size: 12px;
	}
	.typed kbd {
		color: var(--fg);
	}
</style>
