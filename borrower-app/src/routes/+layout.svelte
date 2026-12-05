<script lang="ts">
	import { onMount, type Component } from 'svelte';
	import { resolve } from '$app/paths';
	import type { LayoutProps } from './$types';
	import '../app.css';
	import { short } from '#lib/format.js';
	import { disconnect, restore, setConnectOpener, wallet } from '#lib/wallet.svelte.js';

	let { children }: LayoutProps = $props();
	let dialog = $state<HTMLDialogElement | null>(null);
	// Loaded the first time someone connects: the WalletConnect client is large and most visitors never need it.
	let ConnectDialog = $state<Component<{ ondone: () => void; oncancel: () => void }> | null>(null);

	const close = () => dialog?.close();

	async function openDialog() {
		if (!ConnectDialog) ConnectDialog = (await import('#lib/ConnectDialog.svelte')).default;
		dialog?.showModal();
	}

	onMount(() => {
		// Any page can open the dialog without threading a prop through every route.
		setConnectOpener(openDialog);
		restore();
		return () => setConnectOpener(null);
	});
</script>

<header>
	<strong>PWN borrow · Hedera testnet</strong>
	<nav>
		<a href={resolve('/')}>Offers</a>
		<a href={resolve('loans')}>My loans</a>
	</nav>
	<div class="wallet">
		{#if wallet.sender}
			<span class="muted">
				{wallet.sender.label} · {wallet.account?.id ?? 'no Hedera account'} · {short(wallet.sender.evm)}
			</span>
			<button onclick={disconnect}>Disconnect</button>
		{:else}
			<button onclick={openDialog} disabled={wallet.status === 'connecting'}>
				{wallet.status === 'connecting' ? 'Connecting…' : 'Connect wallet'}
			</button>
		{/if}
	</div>
</header>

<main>
	{#if !wallet.sender && wallet.error && wallet.status === 'idle'}
		<p class="error">Wallet connection failed: {wallet.error}</p>
	{/if}
	{@render children()}
</main>

<dialog bind:this={dialog}>
	{#if ConnectDialog}
		<ConnectDialog ondone={close} oncancel={close} />
	{/if}
</dialog>
