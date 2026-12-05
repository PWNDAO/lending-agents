<script lang="ts">
	import type { Snippet } from 'svelte';

	// A bottom sheet over the app column. `locked` keeps it open (backdrop, Esc and the close button all do nothing)
	// while a transaction is waiting in the wallet or on the network: closing it would hide a step that is still
	// running, and a second attempt could open a second loan.
	let {
		title,
		locked = false,
		onclose,
		children
	}: { title: string; locked?: boolean; onclose: () => void; children: Snippet } = $props();

	let panel = $state<HTMLDivElement | null>(null);
	const close = () => {
		if (!locked) onclose();
	};

	$effect(() => {
		const before = document.activeElement as HTMLElement | null;
		panel?.focus();
		return () => before?.focus?.();
	});
</script>

<svelte:window onkeydown={(e) => e.key === 'Escape' && close()} />

<div class="backdrop" onclick={close} role="presentation">
	<div
		class="sheet"
		bind:this={panel}
		onclick={(e) => e.stopPropagation()}
		onkeydown={(e) => e.stopPropagation()}
		role="dialog"
		aria-modal="true"
		aria-label={title}
		tabindex="-1"
	>
		<div class="head">
			<h3>{title}</h3>
			<button onclick={close} disabled={locked} aria-label="Close" class="btn btn-icon close">
				<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
			</button>
		</div>
		{@render children()}
	</div>
</div>

<style>
	.backdrop {
		position: fixed;
		inset: 0;
		z-index: 20;
		background: color-mix(in srgb, var(--color-neutral-900) 50%, transparent);
		display: flex;
		align-items: flex-end;
		justify-content: center;
	}
	.sheet {
		width: 100%;
		max-width: 520px;
		max-height: 90vh;
		overflow: auto;
		background: var(--color-bg);
		border-top: 1px solid var(--color-divider);
		padding: 20px 20px calc(20px + env(safe-area-inset-bottom));
		box-shadow: var(--shadow-lg);
	}
	.head {
		display: flex;
		justify-content: space-between;
		align-items: center;
		margin-bottom: 4px;
	}
	.head h3 {
		margin: 0;
	}
	.close {
		width: 44px;
		height: 44px;
	}
</style>
