<script lang="ts">
	import { untrack } from 'svelte';
	import type { AppController } from '../lib/app.svelte';

	let { app }: { app: AppController } = $props();

	// The page viewer manages its own DOM; Svelte only gives it a host element.
	// untrack: mounting reads prefs, and a prefs change must not rebuild the viewer
	// and its worker pool.
	function mountViewer(node: HTMLElement) {
		return untrack(() => app.mountViewer(node));
	}
</script>

<div class="viewer-host" {@attach mountViewer}></div>

<style>
	.viewer-host {
		position: absolute;
		inset: 0;
	}
</style>
