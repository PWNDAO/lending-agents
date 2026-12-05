<script lang="ts">
	import { resolve } from '$app/paths';
	import { collateralFor } from '../../../scripts/lib/loan-math.mjs';
	import { fetchOffers } from '#lib/offers.js';
	import { fmt, shown, tokenOf, visibleOffers, type LiveOffer, type OffersData } from '#lib/pwn.js';
	import { day, grouped } from '#lib/format.js';
	import { wallet } from '#lib/wallet.svelte.js';
	import Corners from '#lib/ui/Corners.svelte';
	import Problem from '#lib/ui/Problem.svelte';

	let data = $state<Promise<OffersData>>(fetchOffers());
	let filter = $state<'all' | 'USDC' | 'WHBAR'>('all');
	const retry = () => (data = fetchOffers());

	const FILTERS = [
		['all', 'All'],
		['USDC', 'Borrow USDC'],
		['WHBAR', 'Borrow HBAR']
	] as const;

	function card(o: LiveOffer) {
		const credit = tokenOf(o.credit);
		const coll = tokenOf(o.collateral);
		const perUnit = collateralFor(10n ** BigInt(credit.decimals), BigInt(o.proposal.creditPerCollateralUnit));
		return {
			range: `${grouped(fmt(BigInt(o.proposal.minCreditAmount), credit), 2)}–${grouped(fmt(BigInt(o.max), credit), 2)}`,
			credit: shown(credit),
			lock: `${grouped(fmt(perUnit, coll), 4)} ${shown(coll)} per ${shown(credit)}`,
			apr: o.proposal.accruingInterestAPR / 100,
			term: `${o.proposal.durationOrDate / 86400} days`,
			exp: day(new Date(o.proposal.expiration * 1000))
		};
	}
</script>

<h1 class="page-title">Open offers</h1>
<p class="text-muted lede">
	Fixed-term loans from the lender agent. Repay before the due date to get your collateral back. No price-based
	liquidation.
</p>

<div class="seg filters" role="group" aria-label="Filter offers">
	{#each FILTERS as [k, label] (k)}
		<button onclick={() => (filter = k)} aria-pressed={filter === k}>{label}</button>
	{/each}
</div>

{#await data}
	<p class="text-muted">Loading offers…</p>
{:then d}
	{@const all = visibleOffers(d.offers, wallet.sender?.evm ?? null)}
	{@const offers = all.filter((o) => filter === 'all' || o.credit === filter)}
	{@const hidden = d.offers.length - all.length}
	{#if offers.length === 0}
		<div class="blueprint panel">
			<Corners />
			<h3>No open offers{filter === 'all' ? '' : ' of this kind'}</h3>
			<p class="text-muted" style="margin:0">
				The lender agent posts new ones on Hedera Consensus Service topic {d.offersTopic}.
			</p>
		</div>
	{:else}
		<div class="stack">
			{#each offers as o (o.offer)}
				{@const c = card(o)}
				<a href={resolve('/offer/[seq]', { seq: String(o.offer) })} class="blueprint tile">
					<Corners />
					<div class="tile-head">
						<span class="card-kicker">Offer #{o.offer}</span>
						<span class="tag tag-accent">{c.apr}% APR</span>
					</div>
					<div class="figure">
						<span class="big">{c.range}</span>
						<span class="unit">{c.credit}</span>
					</div>
					<div class="text-muted" style="font-size:13px">Lock {c.lock}</div>
					<div class="facts">
						<div><div class="label">Term</div><div class="v">{c.term}</div></div>
						<div><div class="label">Valid until</div><div class="v">{c.exp}</div></div>
					</div>
				</a>
			{/each}
		</div>
	{/if}
	{#if hidden > 0}
		<p class="text-muted" style="font-size:12px;margin:24px 0 0">
			{hidden} more offer{hidden === 1 ? ' is' : 's are'} reserved for specific borrowers.
		</p>
	{/if}
{:catch e}
	<Problem>{(e as Error).message}</Problem>
	<button onclick={retry} class="btn btn-secondary" style="min-height:44px">Retry</button>
{/await}

<style>
	.filters {
		display: flex;
		margin-bottom: 24px;
	}
	.filters button {
		flex: 1;
		min-height: 44px;
		border: 0;
		cursor: pointer;
		font-size: 14px;
		font-weight: 500;
		background: transparent;
		color: var(--color-text);
	}
	.filters button + button {
		border-left: 1px solid var(--color-divider);
	}
	.filters button[aria-pressed='true'] {
		background: var(--color-accent);
		color: var(--color-bg);
	}
	.facts {
		display: grid;
		grid-template-columns: 1fr 1fr;
		border-top: 1px solid var(--color-divider);
		margin-top: 14px;
	}
	.facts > div {
		padding: 10px 0 0;
	}
	.facts > div + div {
		padding-left: 12px;
		border-left: 1px solid var(--color-divider);
	}
	.v {
		font-size: 15px;
		font-weight: 500;
	}
</style>
