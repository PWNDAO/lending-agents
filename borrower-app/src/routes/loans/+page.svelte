<script lang="ts">
	import { resolve } from '$app/paths';
	import { getLoan, myLoans } from '#lib/chain.js';
	import { fmt, tokenByAddress } from '#lib/pwn.js';
	import { localDate } from '#lib/format.js';
	import { openConnect, wallet } from '#lib/wallet.svelte.js';

	const STATUS: Record<number, string> = {
		0: 'repaid or closed',
		2: 'running',
		3: 'repaid, waiting for lender',
		4: 'defaulted'
	};

	// Status and due date come from chain state: they change long after the LOANCreated event was emitted.
	async function load(evm: `0x${string}`) {
		const loans = await myLoans(evm);
		return Promise.all(
			loans.map(async (l) => {
				const chain = await getLoan(l.loanId);
				return { ...l, status: chain.status, due: chain.defaultTimestamp };
			})
		);
	}

	const evm = $derived(wallet.sender?.evm ?? null);
	const loans = $derived(evm ? load(evm) : null);

	const label = (t: ReturnType<typeof tokenByAddress>, amount: bigint, fallback: string) =>
		t ? `${fmt(amount, t)} ${t.symbol === 'WHBAR' ? 'HBAR' : 'USDC'}` : fallback;
</script>

<h1>My loans</h1>

{#if !wallet.sender}
	<p>Connect a wallet to see its loans.</p>
	<button onclick={openConnect}>Connect wallet</button>
{:else if loans}
	{#await loans}
		<p class="muted">Loading loans…</p>
	{:then list}
		{#if list.length === 0}
			<p>No loans for {wallet.sender.evm} yet.</p>
		{:else}
			<ul class="plain">
				{#each list as l (l.loanId)}
					<li>
						<a href={resolve('/loan/[id]', { id: String(l.loanId) })}>#{l.loanId}</a> ·
						{STATUS[l.status] ?? l.status} · borrowed {label(tokenByAddress(l.credit.assetAddress), l.credit.amount, l.credit.assetAddress)}
						· collateral {label(tokenByAddress(l.collateral.assetAddress), l.collateral.amount, l.collateral.assetAddress)}{#if l.status === 2}
							· due {localDate(l.due)}{/if}
					</li>
				{/each}
			</ul>
		{/if}
	{:catch e}
		<p class="error">{(e as Error).message}</p>
	{/await}
{/if}
