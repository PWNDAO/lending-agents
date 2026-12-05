<script lang="ts">
	import { resolve } from '$app/paths';
	import { getLoan, myLoans } from '#lib/chain.js';
	import { fmt, shown, tokenByAddress } from '#lib/pwn.js';
	import { grouped, when } from '#lib/format.js';
	import { loanStatus } from '#lib/status.js';
	import { openConnect, wallet } from '#lib/wallet.svelte.js';
	import Corners from '#lib/ui/Corners.svelte';
	import Problem from '#lib/ui/Problem.svelte';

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

	const amount = (a: { assetAddress: string; amount: bigint }) => {
		const t = tokenByAddress(a.assetAddress);
		return t ? `${grouped(fmt(a.amount, t), 4)} ${shown(t)}` : a.assetAddress;
	};
</script>

<h1 class="page-title" style="margin-bottom:20px">My loans</h1>

{#if !wallet.sender}
	<div class="blueprint panel" style="margin-top:8px">
		<Corners />
		<h3>Connect a wallet</h3>
		<p class="text-muted" style="margin:0 0 16px">Loans are read from the connected address.</p>
		<button onclick={openConnect} class="btn btn-primary blueprint" style="min-height:48px;width:100%"
			><Corners />Connect wallet</button
		>
	</div>
{:else if loans}
	{#await loans}
		<p class="text-muted">Loading loans…</p>
	{:then list}
		{#if list.length === 0}
			<div class="blueprint panel">
				<Corners />
				<h3>No loans yet</h3>
				<p class="text-muted" style="margin:0 0 16px;overflow-wrap:anywhere">
					Nothing borrowed from {wallet.sender.evm}.
				</p>
				<a href={resolve('/')} class="btn btn-secondary" style="min-height:44px">See open offers</a>
			</div>
		{:else}
			<div class="stack">
				{#each list as l (l.loanId)}
					{@const s = loanStatus(l.status)}
					<a href={resolve('/loan/[id]', { id: String(l.loanId) })} class="blueprint tile">
						<Corners />
						<div class="tile-head">
							<span class="card-kicker">Loan #{l.loanId}</span>
							<span class={s.tag}>{s.label}</span>
						</div>
						<div class="figure">
							<span class="big" style="font-size:34px">{amount(l.credit)}</span>
							<span class="unit" style="font-size:18px">borrowed</span>
						</div>
						<div class="text-muted" style="font-size:13px">Collateral {amount(l.collateral)}</div>
						{#if l.status === 2 || l.status === 4}
							<div class="due">
								<span class="text-muted">{l.status === 2 ? 'Due' : 'Was due'}</span>
								<span style="font-weight:500">{when(new Date(l.due * 1000))}</span>
							</div>
						{/if}
					</a>
				{/each}
			</div>
		{/if}
	{:catch e}
		<Problem>{(e as Error).message}</Problem>
	{/await}
{/if}

<style>
	.due {
		margin-top: 14px;
		border-top: 1px solid var(--color-divider);
		padding-top: 10px;
		font-size: 13px;
		display: flex;
		justify-content: space-between;
		gap: 12px;
	}
</style>
