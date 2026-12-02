<script lang="ts">
	import type { AppController } from '../lib/app.svelte';

	let { app }: { app: AppController } = $props();

	const o = $derived(app.smart.overview);
	const t = $derived(o ? o.targets[o.index] : null);

	// Redrawn whenever the app sets a new region (next_preview, a new overview).
	function draw(canvas: HTMLCanvasElement) {
		const b = app.overviewImage;
		if (!b) return;
		const dpr = window.devicePixelRatio || 1;
		canvas.width = b.width;
		canvas.height = b.height;
		canvas.style.width = `${b.width / dpr}px`;
		canvas.style.height = `${b.height / dpr}px`;
		canvas.getContext('2d')!.drawImage(b, 0, 0);
	}
</script>

{#if o && t}
	<button type="button" class={['overview', { bottom: app.overviewBottom }]} data-testid="overview" title="Go there" onclick={() => app.gotoOverview()}>
		<span class="caption" data-testid="overview-caption">
			{o.title} · page {t.page + 1}{#if o.targets.length > 1}&nbsp;· {o.index + 1} of {o.targets.length}{/if}
		</span>
		{#if app.overviewImage}
			<canvas {@attach draw}></canvas>
		{:else}
			<span class="wait">Rendering…</span>
		{/if}
	</button>
{/if}

<style>
	.overview {
		position: absolute;
		top: 12px;
		left: 50%;
		transform: translateX(-50%);
		max-width: calc(100% - 24px);
		display: flex;
		flex-direction: column;
		padding: 0;
		background: var(--panel);
		color: var(--fg);
		border: 1px solid var(--accent);
		border-radius: 6px;
		box-shadow: 0 6px 30px rgb(0 0 0 / 0.5);
		overflow: hidden;
		cursor: pointer;
		z-index: 15;
		font: inherit;
		text-align: left;
	}
	.overview.bottom {
		top: auto;
		bottom: 12px;
	}
	.caption {
		padding: 4px 8px;
		font: 12px var(--mono);
		color: var(--muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	canvas {
		display: block;
		background: #fff;
	}
	.wait {
		padding: 2rem 4rem;
		color: var(--muted);
	}
</style>
