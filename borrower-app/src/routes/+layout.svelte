<script lang="ts">
	import { onMount, type Component } from 'svelte';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import type { LayoutProps } from './$types';
	import '../app.css';
	import { short } from '#lib/format.js';
	import { disconnect, restore, setConnectOpener, wallet } from '#lib/wallet.svelte.js';
	import Sheet from '#lib/ui/Sheet.svelte';
	import Rows from '#lib/ui/Rows.svelte';
	import Problem from '#lib/ui/Problem.svelte';

	let { children }: LayoutProps = $props();
	let sheet = $state<'connect' | 'account' | null>(null);
	// Loaded the first time someone connects: the WalletConnect client is large and most visitors never need it.
	let ConnectDialog = $state<Component<{ ondone: () => void; oncancel: () => void }> | null>(null);

	const close = () => (sheet = null);

	async function openConnect() {
		if (!ConnectDialog) ConnectDialog = (await import('#lib/ConnectDialog.svelte')).default;
		sheet = 'connect';
	}

	onMount(() => {
		// Any page can open the sheet without threading a prop through every route.
		setConnectOpener(openConnect);
		restore();
		return () => setConnectOpener(null);
	});

	const route = $derived(page.route.id);
	const detail = $derived(
		route === '/offer/[seq]'
			? { title: `Offer #${page.params.seq}`, back: resolve('/') }
			: route === '/loan/[id]'
				? { title: `Loan #${page.params.id}`, back: resolve('/loans') }
				: null
	);
</script>

<div class="shell">
	<header class="topbar">
		{#if detail}
			<a href={detail.back} class="back" aria-label="Back">
				<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
			</a>
			<div class="title">{detail.title}</div>
		{:else}
			<div style="display:flex;align-items:baseline;gap:8px">
				<a href={resolve('/')} class="brand">PWN Borrow</a>
				<span class="tag tag-outline" style="font-size:10px;padding:1px 6px;letter-spacing:0.08em;text-transform:uppercase">Testnet</span>
			</div>
		{/if}
		{#if wallet.sender}
			<button onclick={() => (sheet = 'account')} class="btn btn-secondary wallet-chip">
				<span class="dot"></span><span class="id">{wallet.account?.id ?? short(wallet.sender.evm)}</span>
			</button>
		{:else}
			<button onclick={openConnect} class="btn btn-secondary wallet-chip" disabled={wallet.status === 'connecting'}>
				<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" /><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" /></svg>
				{wallet.status === 'connecting' ? 'Connecting…' : 'Connect'}
			</button>
		{/if}
	</header>

	<main>
		{#if !wallet.sender && wallet.error && wallet.status === 'idle' && sheet !== 'connect'}
			<Problem>Wallet connection failed: {wallet.error}</Problem>
		{/if}
		{@render children()}
	</main>

	{#if !detail}
		<nav class="tabbar">
			<a href={resolve('/')} aria-current={route === '/' ? 'page' : undefined}>
				<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h.01M3 18h.01M3 6h.01M8 12h13M8 18h13M8 6h13" /></svg>
				Offers
			</a>
			<a href={resolve('/loans')} aria-current={route === '/loans' ? 'page' : undefined}>
				<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="12" x="2" y="6" rx="2" /><circle cx="12" cy="12" r="2" /><path d="M6 12h.01M18 12h.01" /></svg>
				My loans
			</a>
			<a href={resolve('/lend')} aria-current={route === '/lend' ? 'page' : undefined}>
				<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" /></svg>
				Lend
			</a>
		</nav>
	{/if}
</div>

{#if sheet === 'connect' && ConnectDialog}
	<Sheet title="Connect a wallet" onclose={close}>
		<ConnectDialog ondone={close} oncancel={close} />
	</Sheet>
{:else if sheet === 'account' && wallet.sender}
	<Sheet title="Wallet" onclose={close}>
		<div style="margin-top:8px">
			<Rows
				rows={[
					{ k: 'Route', v: wallet.sender.label },
					{ k: 'Account', v: wallet.account?.id ?? 'No Hedera account yet' },
					{ k: 'Address', v: short(wallet.sender.evm) }
				]}
			/>
		</div>
		<button
			onclick={async () => {
				close();
				await disconnect();
			}}
			class="btn btn-secondary"
			style="width:100%;min-height:48px;margin-top:20px">Disconnect</button
		>
	</Sheet>
{/if}
