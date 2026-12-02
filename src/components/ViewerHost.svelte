<script lang="ts">
	import type { AppController } from '../lib/app.svelte';

	let { app }: { app: AppController } = $props();

	// The page viewer manages its own DOM; Svelte only gives it a host element.
	function mountViewer(node: HTMLElement) {
		return app.mountViewer(node);
	}
</script>

<div class="viewer-host" {@attach mountViewer}></div>

<style>
	.viewer-host {
		position: absolute;
		inset: 0;
	}
</style>
