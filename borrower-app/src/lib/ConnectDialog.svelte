<script lang="ts">
	import { onMount } from 'svelte';
	import { discoverWallets, type InjectedWallet } from '#lib/senders/evm.js';
	import type { DAppConnector } from '@hashgraph/hedera-wallet-connect/dist/lib/dapp/index.js';
	import type { ExtensionData } from '@hashgraph/hedera-wallet-connect/dist/lib/shared/index.js';
	import { connectEvm, connectHedera, disconnect, wallet } from '#lib/wallet.svelte.js';
	import Problem from '#lib/ui/Problem.svelte';

	let { ondone, oncancel }: { ondone: () => void; oncancel: () => void } = $props();
	let browserWallets = $state<InjectedWallet[] | null>(null);
	let extensions = $state<ExtensionData[] | null>(null);
	let waitingFor = $state<string | null>(null);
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

	async function choose(name: string, run: () => Promise<void>) {
		waitingFor = name;
		await run();
		waitingFor = null;
		// A late rejection (user closed the wallet UI) is discarded: the sheet is gone.
		if (wallet.sender) ondone();
		if (wallet.error) await disconnect();
	}

	const pickEvm = (w: InjectedWallet) => choose(w.info.name, () => connectEvm(w));
	const pickExtension = (e: ExtensionData) => choose(e.name ?? e.id, () => connectHedera(e.id));
	// WalletConnect's own modal sits under our sheet, so ours must close first or it would cover it.
	const pickQr = () => {
		oncancel();
		void choose('WalletConnect', () => connectHedera());
	};
	const cancel = () => {
		waitingFor = null;
		void disconnect();
	};
</script>

{#if wallet.status === 'connecting'}
	<div class="waiting">
		<div class="big">Waiting for {waitingFor ?? 'your wallet'}…</div>
		<div class="text-muted" style="font-size:14px">Approve the connection in your wallet.</div>
		<div><button onclick={cancel} class="btn btn-secondary" style="margin-top:14px;min-height:44px">Cancel</button></div>
	</div>
{:else}
	{#if wallet.error}
		<div style="margin-top:12px"><Problem>{wallet.error}</Problem></div>
	{/if}

	<h6>Browser wallet · EVM, ECDSA accounts</h6>
	{#if browserWallets === null}
		<p class="text-muted note">Looking for browser wallets…</p>
	{:else if browserWallets.length === 0}
		<p class="text-muted note">No browser wallet found.</p>
	{:else}
		{#each browserWallets as w (w.info.rdns)}
			<button class="row" onclick={() => pickEvm(w)}>
				<span class="mark">{#if w.info.icon}<img src={w.info.icon} alt="" />{:else}{w.info.name[0]}{/if}</span>{w.info.name} (EVM)
			</button>
		{/each}
	{/if}

	<h6>Hedera wallet · WalletConnect, any account type</h6>
	{#if extensions === null}
		<p class="text-muted note">Loading…</p>
	{:else}
		{#each extensions as e (e.id)}
			<button class="row" onclick={() => pickExtension(e)}>
				<span class="mark">{#if e.icon}<img src={e.icon} alt="" />{:else}{(e.name ?? e.id)[0]}{/if}</span>{e.name ?? e.id} (WalletConnect)
			</button>
		{/each}
		<button class="row" onclick={pickQr}><span class="mark">Q</span>QR code (mobile)</button>
	{/if}
{/if}

<style>
	h6 {
		margin: 20px 0 8px;
	}
	.note {
		font-size: 14px;
		padding: 12px 0;
		margin: 0;
		border-top: 1px solid var(--color-divider);
	}
	.row {
		display: flex;
		align-items: center;
		gap: 14px;
		width: 100%;
		min-height: 56px;
		padding: 8px 0;
		background: transparent;
		border: 0;
		border-top: 1px solid var(--color-divider);
		color: var(--color-text);
		font-size: 16px;
		cursor: pointer;
		text-align: left;
	}
	.row:hover {
		background: color-mix(in srgb, var(--color-text) 4%, transparent);
	}
	.mark {
		flex: none;
		width: 32px;
		height: 32px;
		display: grid;
		place-items: center;
		border: 1px solid var(--color-divider);
		font-family: var(--font-heading);
		font-weight: 600;
		font-size: 18px;
		color: var(--color-accent-700);
	}
	.mark img {
		width: 20px;
		height: 20px;
	}
	.waiting {
		padding: 28px 0 12px;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.waiting .big {
		font-family: var(--font-heading);
		font-weight: 600;
		font-size: 24px;
	}
</style>
