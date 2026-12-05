<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { loanCreatedFrom, usdcState, whbarBalance } from '#lib/chain.js';
	import { fetchOffers, fmt, parseAmount, planBorrow, shown, terms, tokenOf } from '#lib/pwn.js';
	import { localIso } from '#lib/format.js';
	import { Run } from '#lib/runner.svelte.js';
	import { openConnect, wallet } from '#lib/wallet.svelte.js';
	import StepList from '#lib/StepList.svelte';

	const seq = Number(page.params.seq);
	let amountInput = $state(page.url.searchParams.get('amount') ?? '');
	let keepWhbar = $state(false);
	let data = $state(fetchOffers());
	let run = $state<Run | null>(null);
	let notice = $state<string | null>(null);
	let open = $state<{ id: bigint; dueBy: Date } | null>(null);

	const retry = () => (data = fetchOffers());
	const tryAgain = () => {
		run = null;
		notice = null;
		open = null;
	};

	// The loan id is in the createLOAN receipt; the due date starts when the loan is opened.
	function finished(o: { proposal: { durationOrDate: number } }): string {
		const id = run?.results.map((r) => loanCreatedFrom(r.logs)).findLast((x) => x !== null) ?? null;
		if (id === null) return 'All steps are done.';
		open = { id, dueBy: new Date(Date.now() + o.proposal.durationOrDate * 1000) };
		return `Loan #${id} is open. Repay by ${open.dueBy.toLocaleString()}.`;
	}
</script>

<h1>Offer #{seq}</h1>
<p><a href={resolve('/')}>All offers</a></p>

{#await data}
	<p class="muted">Loading…</p>
{:then d}
	{@const o = d.offers.find((x) => x.offer === seq)}
	{#if !o}
		<p>Offer #{seq} is not available any more (used up, expired or withdrawn).</p>
	{:else if wallet.sender && o.proposal.allowedAcceptor !== '0x0000000000000000000000000000000000000000' && o.proposal.allowedAcceptor.toLowerCase() !== wallet.sender.evm.toLowerCase()}
		<p>This offer is reserved for {o.proposal.allowedAcceptor}.</p>
	{:else}
		{@const credit = tokenOf(o.credit)}
		{@const coll = tokenOf(o.collateral)}
		{@const min = BigInt(o.proposal.minCreditAmount)}
		{@const max = BigInt(o.max)}
		{@const amount = parseAmount(amountInput, credit.decimals)}
		{@const valid = amount !== null && amount >= min && amount <= max}
		{@const t = valid ? terms(o, amount, d.hbarUsd.price, Math.floor(Date.now() / 1000)) : null}

		<p>
			<label>
				How much {shown(credit)} to borrow:
				<input type="text" bind:value={amountInput} inputmode="decimal" size="12" />
			</label>
		</p>
		{#if !valid}
			<p class="error">Enter an amount between {fmt(min, credit)} and {fmt(max, credit)} {shown(credit)}</p>
		{:else if t}
			<table>
				<tbody>
					<tr><th>Borrowed</th><td class="num">{fmt(amount, credit)} {shown(credit)}</td></tr>
					<tr><th>Collateral</th><td class="num">{fmt(t.collateral, coll)} {shown(coll)}</td></tr>
					<tr><th>APR</th><td class="num">{t.aprPercent}%</td></tr>
					<tr><th>Term</th><td class="num">{t.termDays} days</td></tr>
					<tr><th>Total to repay</th><td class="num">{fmt(t.repay, credit)} {shown(credit)}</td></tr>
					<tr><th>Due by</th><td class="num">{localIso(t.dueBy.toISOString())}</td></tr>
					<tr>
						<th>USD value</th>
						<td class="num">
							{t.usd.borrowed.toFixed(2)} borrowed, {t.usd.collateral.toFixed(2)} collateral (at {d.hbarUsd.price}
							USD per HBAR)
						</td>
					</tr>
					<tr><th>LTV</th><td class="num">{t.ltvPercent.toFixed(1)}%</td></tr>
				</tbody>
			</table>

			<ul>
				<li>You borrow {fmt(amount, credit)} {shown(credit)} now.</li>
				<li>
					You lock {fmt(t.collateral, coll)} {shown(coll)} as collateral.{' '}{#if coll.symbol === 'WHBAR'}Your HBAR is
						wrapped to WHBAR inside the loan.{/if}
				</li>
				<li>
					Interest is {t.aprPercent}% a year, charged per minute. Repaying at the end of the {t.termDays}-day term costs
					{fmt(t.repay, credit)} {shown(credit)} in total ({fmt(t.interest, credit)} interest).
				</li>
				<li>
					Repay any time before {localIso(t.dueBy.toISOString())} to get your collateral back. Repayment is all at once.
				</li>
				<li>
					There is no price-based liquidation: if you don't repay in time, the lender keeps the collateral and you keep
					what you borrowed.
				</li>
				<li>
					Your wallet will show the "Open the loan" step as raw contract data. These terms are what that data encodes.
				</li>
			</ul>

			{#if !wallet.sender}
				<p><button onclick={openConnect}>Connect a wallet to borrow</button></p>
			{:else if !wallet.account}
				<p>
					This address has no Hedera account yet. Send it testnet HBAR from <a
						href="https://portal.hedera.com/faucet"
						target="_blank"
						rel="noreferrer">https://portal.hedera.com/faucet</a
					> (paste the 0x address), then reload.
				</p>
			{:else}
				{@const account = wallet.account}
				{@const sender = wallet.sender}
				{#await Promise.all([usdcState(account.id), whbarBalance(sender.evm)])}
					<p class="muted">Reading your balances…</p>
				{:then [usdc, whbar]}
					{@const plan = planBorrow({ offer: o, amount, account, usdc, whbar, keepWhbar })}
					{#if 'error' in plan}
						<p class="error">{plan.error}</p>
					{:else}
						{#if credit.symbol === 'WHBAR'}
							<label><input type="checkbox" bind:checked={keepWhbar} /> Keep borrowed HBAR as WHBAR</label>
						{/if}
						{#if notice}<p>{notice}</p>{/if}
						{#if run}
							<StepList
								{run}
								onrecheck={async () => {
									if ((await run!.recheck()) === 'done') notice = finished(o);
								}}
							/>
						{:else}
							<p class="muted">Your wallet will ask you to confirm {plan.steps.length} transaction{plan.steps.length === 1 ? '' : 's'}:</p>
							<ol class="plain">
								{#each plan.steps as s, i (i)}
									<li>{i + 1}. {s.label}</li>
								{/each}
							</ol>
						{/if}
						{#if !run}
							<button
								onclick={async () => {
									tryAgain();
									// The offer may have been taken or shrunk since the page loaded, so re-read it before signing.
									const fresh = await fetchOffers();
									const now = fresh.offers.find((x) => x.offer === seq);
									if (!now) return (notice = `Offer #${seq} changed: it is no longer live. Pick another offer.`);
									if (amount > BigInt(now.max))
										return (notice = `Offer #${seq} changed: only ${fmt(BigInt(now.max), credit)} ${shown(credit)} is left. Pick the amount again.`);
									const current = planBorrow({ offer: now, amount, account, usdc, whbar, keepWhbar });
									if ('error' in current) return (notice = current.error);
									run = new Run(sender);
									if ((await run.start(current.steps)) === 'done') notice = finished(now);
								}}
							>
								Borrow {fmt(amount, credit)} {shown(credit)}
							</button>
						{:else if run.items.some((i) => i.status === 'failed')}
							<button onclick={tryAgain}>Try again</button>
						{/if}
						{#if open}
							<p><a href={resolve('/loan/[id]', { id: String(open.id) })}>Open loan #{open.id}</a></p>
						{/if}
					{/if}
				{:catch e}
					<p class="error">{(e as Error).message}</p>
				{/await}
			{/if}
		{/if}
	{/if}
{:catch e}
	<p class="error">{(e as Error).message}</p>
	<button onclick={retry}>Retry</button>
{/await}
