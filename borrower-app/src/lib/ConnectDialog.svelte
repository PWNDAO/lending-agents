<script lang="ts">
	import { onMount } from 'svelte';
	import { discoverWallets, type InjectedWallet } from '#lib/senders/evm.js';
	import type { DAppConnector } from '@hashgraph/hedera-wallet-connect/dist/lib/dapp/index.js';
	import type { ExtensionData } from '@hashgraph/hedera-wallet-connect/dist/lib/shared/index.js';
	import { connectEvm, connectHedera, disconnect, wallet } from '#lib/wallet.svelte.js';

	let { ondone, oncancel }: { ondone: () => void; oncancel: () => void } = $props();
	let browserWallets = $state<InjectedWallet[] | null>(null);
	let extensions = $state<ExtensionData[] | null>(null);
	let hedera: DAppConnector | null = null;

	onMount(() => {
		const stop = discoverWallets((list) => (browserWallets = list));
		// Loaded on demand: the WalletConnect chunk is large and most visitors use a browser wallet.
		(async () => {
			const { initConnector, availableExtensions } = await import('#lib/senders/walletconnect.js');
			hedera = await initConnector();
			extensions = availableExtensions(hedera);
		})().catch(() => (extensions = []));
		return stop;
	});

	async function choose(run: () => Promise<void>) {
		await run();
		// A late rejection (user closed the wallet UI) is discarded: the dialog is gone.
		if (wallet.sender) ondone();
		if (wallet.error) await disconnect();
	}

	const pickEvm = (w: InjectedWallet) => choose(() => connectEvm(w));
	const pickExtension = (id: string) => choose(() => connectHedera(id));
	// WalletConnect's own modal is not in the top layer, so ours must close first or it would cover it.
	const pickQr = () => {
		oncancel();
		void choose(() => connectHedera());
	};
</script>

<h2>Connect a wallet</h2>

<h3>Browser wallet (EVM, ECDSA accounts)</h3>
{#if browserWallets === null}
	<p class="muted">Looking for browser wallets…</p>
{:else if browserWallets.length === 0}
	<p class="muted">No browser wallet found</p>
{:else}
	<div class="wallets">
		{#each browserWallets as w (w.info.rdns)}
			<button onclick={() => pickEvm(w)} disabled={wallet.status === 'connecting'}>
				{#if w.info.icon}<img src={w.info.icon} alt="" />{/if}{w.info.name}
			</button>
		{/each}
	</div>
{/if}

<h3>Hedera wallet over WalletConnect (any account type)</h3>
{#if extensions === null}
	<p class="muted">Loading…</p>
{:else}
	<div class="wallets">
		{#each extensions as e (e.id)}
			<button onclick={() => pickExtension(e.id)} disabled={wallet.status === 'connecting'}>
				{#if e.icon}<img src={e.icon} alt="" />{/if}{e.name ?? e.id}
			</button>
		{/each}
		<button onclick={pickQr} disabled={wallet.status === 'connecting'}>QR code (mobile)</button>
	</div>
{/if}

{#if wallet.status === 'connecting'}
	<p>Waiting for your wallet… <button onclick={() => { void disconnect(); oncancel(); }}>Cancel</button></p>
{/if}
{#if wallet.error}
	<p class="error">{wallet.error}</p>
{/if}
<p class="muted"><button onclick={oncancel}>Close</button></p>
