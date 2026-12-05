<script lang="ts">
	import { resolve } from '$app/paths';
	import { collateralFor } from '../../../scripts/lib/loan-math.mjs';
	import { fetchOffers, fmt, shown, tokenOf, visibleOffers, type OffersData } from '#lib/pwn.js';
	import { localIso } from '#lib/format.js';
	import { wallet } from '#lib/wallet.svelte.js';

	let data = $state<Promise<OffersData>>(fetchOffers());
	const retry = () => (data = fetchOffers());
</script>

<h1>Open offers</h1>

{#await data}
	<p class="muted">Loading offers…</p>
{:then d}
	{@const offers = visibleOffers(d.offers, wallet.sender?.evm ?? null)}
	{@const hidden = d.offers.length - offers.length}
	{#if offers.length === 0}
		<p>No open offers right now. The lender agent posts new ones on Hedera Consensus Service topic {d.offersTopic}.</p>
	{:else}
		<ul class="plain">
			{#each offers as o (o.offer)}
				{@const credit = tokenOf(o.credit)}
				{@const coll = tokenOf(o.collateral)}
				{@const cpcu = BigInt(o.proposal.creditPerCollateralUnit)}
				<li>
					<a href={resolve('/offer/[seq]', { seq: String(o.offer) })}>Offer #{o.offer}</a> —
					borrow {fmt(BigInt(o.proposal.minCreditAmount), credit)}–{fmt(BigInt(o.max), credit)}
					{shown(credit)} · lock
					{fmt(collateralFor(10n ** BigInt(credit.decimals), cpcu), coll)}
					{shown(coll)} per {shown(credit)} · {o.proposal.accruingInterestAPR / 100}% APR ·
					{o.proposal.durationOrDate / 86400} days · valid until {localIso(new Date(o.proposal.expiration * 1000).toISOString())}
				</li>
			{/each}
		</ul>
		{#if hidden > 0}
			<p class="muted">{hidden} more offer{hidden === 1 ? ' is' : 's are'} reserved for specific borrowers.</p>
		{/if}
	{/if}
{:catch e}
	<p class="error">{(e as Error).message}</p>
	<button onclick={retry}>Retry</button>
{/await}
