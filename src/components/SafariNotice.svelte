<script lang="ts">
	// Safari deletes a site's storage after seven days without a visit (OPFS included).
	// There is no feature to detect that policy, so Safari is detected from the user
	// agent for this purpose only.
	const ua = navigator.userAgent;
	const isSafari = /Safari\//.test(ua) && !/(Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS)\//.test(ua);
	const standalone =
		matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
	const ACK = 'vim-pdf-safari-ack';

	let acknowledged = $state(localStorage.getItem(ACK) === '1');

	function acknowledge() {
		localStorage.setItem(ACK, '1');
		acknowledged = true;
	}
</script>

{#if isSafari}
	{#if !acknowledged}
		<div class="overlay" role="presentation">
			<div class="dialog" role="alertdialog" aria-labelledby="safari-title">
				<h2 id="safari-title">Safari may delete your library</h2>
				<p>
					In a normal Safari tab, Safari deletes this site's stored PDFs, marks and settings after seven days without a
					visit. Web apps added to the Dock keep their data with regular use, but Apple doesn't guarantee it.
				</p>
				<ul>
					<li>Use <b>File → Add to Dock</b> (macOS Sonoma or later) and open Vim PDF from the Dock.</li>
					<li>Export your library regularly (export arrives in phase 5).</li>
				</ul>
				<button type="button" onclick={acknowledge} {@attach (el) => el.focus()}>I understand</button>
			</div>
		</div>
	{:else if !standalone}
		<div class="banner" role="status">
			Safari tab: data is deleted after 7 days without a visit. Use File → Add to Dock, and export regularly.
		</div>
	{/if}
{/if}

<style>
	.overlay {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgb(0 0 0 / 0.6);
		z-index: 40;
	}
	.dialog {
		width: min(520px, 92vw);
		padding: 1rem 1.25rem;
		background: var(--panel);
		border: 1px solid var(--warn);
		border-radius: 8px;
	}
	h2 {
		margin: 0 0 0.5rem;
		font-size: 17px;
	}
	button {
		padding: 0.4rem 1rem;
		background: var(--panel-2);
		color: var(--fg);
		border: 1px solid var(--warn);
		border-radius: 5px;
		font: inherit;
		cursor: pointer;
	}
	.banner {
		position: absolute;
		top: 0;
		left: 0;
		right: 0;
		padding: 0.35rem 0.75rem;
		background: #3b2f12;
		color: var(--warn);
		font-size: 13px;
		z-index: 12;
	}
</style>
