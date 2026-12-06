<script lang="ts">
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { loanCreatedFrom, usdcState, whbarBalance } from '#lib/chain.js';
	import { ZERO } from '#lib/config.js';
	import { fetchOffers } from '#lib/offers.js';
	import { fmt, parseAmount, planBorrow, shown, terms, tokenOf, type LiveOffer } from '#lib/pwn.js';
	import { grouped, when } from '#lib/format.js';
	import { Run } from '#lib/runner.svelte.js';
	import type { Step } from '#lib/steps.js';
	import { openConnect, wallet } from '#lib/wallet.svelte.js';
	import StepList from '#lib/StepList.svelte';
	import Corners from '#lib/ui/Corners.svelte';
	import Rows from '#lib/ui/Rows.svelte';
	import Sheet from '#lib/ui/Sheet.svelte';
	import Problem from '#lib/ui/Problem.svelte';

	const seq = Number(page.params.seq);
	// Links put the query inside the hash (`#/offer/24?amount=5`), where page.url.searchParams does not see it under
	// hash routing; a query before the hash works too.
	const hashQuery = new URLSearchParams(page.url.hash.split('?')[1] ?? '');
	const param = (k: string) => page.url.searchParams.get(k) ?? hashQuery.get(k);
	// A link may name the topic to read the offer from, so it works whatever app default this build has.
	const topic = param('topic') ?? undefined;
	let amountInput = $state(param('amount') ?? '');
	let keepWhbar = $state(false);
	let copied = $state(false);
	let data = $state(fetchOffers(topic));
	let sheet = $state(false);
	let starting = $state(false); // re-reading the offer before the first wallet prompt
	let run = $state<Run | null>(null);
	let notice = $state<string | null>(null);
	let open = $state<{ id: bigint; dueBy: Date } | null>(null);

	const retry = () => (data = fetchOffers(topic));
	const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

	// Start from the smallest amount the offer allows, unless the URL picked one.
	$effect(() => {
		data.then((d) => {
			const o = d.offers.find((x) => x.offer === seq);
			if (o && amountInput === '') amountInput = fmt(BigInt(o.proposal.minCreditAmount), tokenOf(o.credit));
		}, () => {});
	});

	const balances = $derived(
		wallet.sender && wallet.account
			? Promise.all([usdcState(wallet.account.id), whbarBalance(wallet.sender.evm)])
			: null
	);

	const phase = $derived.by(() => {
		if (!run) return starting ? 'starting' : 'review';
		if (run.items.some((i) => i.status === 'failed')) return 'failed';
		if (run.items.some((i) => i.status === 'pending')) return 'pending';
		if (run.items.every((i) => i.status === 'done')) return 'done';
		return 'running';
	});
	const locked = $derived(phase === 'starting' || phase === 'running');

	const reset = () => {
		run = null;
		notice = null;
		open = null;
	};
	const closeSheet = () => {
		sheet = false;
		if (phase !== 'pending') reset(); // a pending step stays visible so it can be re-checked
	};

	// The loan id is in the createLOAN receipt; the due date starts when the loan is opened.
	function finished(o: LiveOffer): void {
		const id = run?.results.map((r) => loanCreatedFrom(r.logs)).findLast((x) => x !== null) ?? null;
		if (id === null) notice = 'All steps are done.';
		else open = { id, dueBy: new Date(Date.now() + o.proposal.durationOrDate * 1000) };
	}

	// After a failure: once the loan is open, only the steps after it are sent again (a fresh plan would open a
	// second loan); before that, the offer and balances are re-read and the plan rebuilt.
	async function tryAgain(o: LiveOffer) {
		if (run && run.results.some((r) => loanCreatedFrom(r.logs) !== null)) {
			if ((await run.resume()) === 'done') finished(o);
		} else reset();
	}

	async function start(amount: bigint) {
		const sender = wallet.sender;
		const account = wallet.account;
		if (!sender || !account) return;
		reset();
		starting = true;
		let now: LiveOffer | undefined;
		let steps: Step[];
		try {
			// The offer may have been taken or shrunk since the page loaded, and balances may have moved, so re-read both
			// and sign the plan built from them, not the one on screen.
			const fresh = await fetchOffers(topic);
			now = fresh.offers.find((x) => x.offer === seq);
			if (!now) return void (notice = `Offer #${seq} changed: it is no longer live. Pick another offer.`);
			const credit = tokenOf(now.credit);
			if (amount > BigInt(now.max))
				return void (notice = `Offer #${seq} changed: only ${fmt(BigInt(now.max), credit)} ${shown(credit)} is left. Pick the amount again.`);
			const [usdc, whbar] = await Promise.all([usdcState(account.id), whbarBalance(sender.evm)]);
			const current = planBorrow({ offer: now, amount, account, usdc, whbar, keepWhbar });
			if ('error' in current) return void (notice = cap(current.error));
			steps = current.steps;
		} catch (e) {
			return void (notice = (e as Error).message);
		} finally {
			starting = false;
		}
		const r = (run = new Run(sender));
		if ((await r.start(steps)) === 'done') finished(now);
	}
</script>

{#await data}
	<p class="text-muted">Loading…</p>
{:then d}
	{@const o = d.offers.find((x) => x.offer === seq)}
	{#if !o}
		<div class="blueprint panel">
			<Corners />
			<h3>Offer #{seq} is gone</h3>
			<p class="text-muted">It was used up, expired or withdrawn.</p>
			<a href={resolve('/')} class="btn btn-secondary" style="min-height:44px">See open offers</a>
		</div>
	{:else if wallet.sender && o.proposal.allowedAcceptor !== ZERO && o.proposal.allowedAcceptor.toLowerCase() !== wallet.sender.evm.toLowerCase()}
		<div class="blueprint panel">
			<Corners />
			<h3>Reserved offer</h3>
			<p class="text-muted" style="overflow-wrap:anywhere">This offer is reserved for {o.proposal.allowedAcceptor}.</p>
		</div>
	{:else}
		{@const credit = tokenOf(o.credit)}
		{@const coll = tokenOf(o.collateral)}
		{@const min = BigInt(o.proposal.minCreditAmount)}
		{@const max = BigInt(o.max)}
		{@const amount = parseAmount(amountInput, credit.decimals)}
		{@const valid = amount !== null && amount >= min && amount <= max}
		{@const t = valid ? terms(o, amount, d.hbarUsd.price, Math.floor(Date.now() / 1000)) : null}
		{@const dp = credit.symbol === 'USDC' ? 2 : 1}

		<div class="tile-head" style="margin-bottom:6px">
			<span class="card-kicker">Offer #{o.offer}</span>
			<span class="tag tag-accent">{o.proposal.accruingInterestAPR / 100}% APR · {o.proposal.durationOrDate / 86400} days</span>
		</div>
		<h1 style="font-size:34px;margin:0 0 20px">Borrow {shown(credit)}</h1>
		{#if o.open}
			<!-- The same link an agent returns from /borrow/data or /v1/quote, so a human can pass the terms on. -->
			<p class="text-muted" style="font-size:12px;margin:-12px 0 20px">
				<button
					class="btn btn-secondary"
					style="min-height:32px;padding:0 10px;font-size:12px"
					onclick={async () => {
						await navigator.clipboard.writeText(o.open ?? '');
						copied = true;
						setTimeout(() => (copied = false), 1500);
					}}
				>
					{copied ? 'Link copied' : 'Copy link to this offer'}
				</button>
			</p>
		{/if}

		<div class="blueprint amount">
			<Corners />
			<label for="amt" class="label">Amount</label>
			<div class="amount-row">
				<input id="amt" bind:value={amountInput} inputmode="decimal" autocomplete="off" />
				<span class="unit">{shown(credit)}</span>
			</div>
			<input
				type="range"
				min={Number(fmt(min, credit))}
				max={Number(fmt(max, credit))}
				step={10 ** -dp}
				value={valid ? Number(amountInput) : Number(fmt(min, credit))}
				oninput={(e) => (amountInput = String(Number(Number(e.currentTarget.value).toFixed(dp))))}
				aria-label="Amount"
			/>
			<div class="text-muted ends">
				<span>{grouped(fmt(min, credit))} {shown(credit)}</span><span>{grouped(fmt(max, credit))} {shown(credit)}</span>
			</div>
		</div>

		{#if !valid || !t}
			<div style="margin-top:12px">
				<Problem>Enter an amount between {grouped(fmt(min, credit))} and {grouped(fmt(max, credit))} {shown(credit)}</Problem>
			</div>
		{:else}
			<div style="margin-top:24px">
				<Rows
					rows={[
						{ k: 'You get', v: `${grouped(fmt(amount, credit))} ${shown(credit)}` },
						{ k: 'You lock', v: `${grouped(fmt(t.collateral, coll))} ${shown(coll)}` },
						{ k: 'Interest', v: `${grouped(fmt(t.interest, credit))} ${shown(credit)}` },
						{ k: 'Total to repay', v: `${grouped(fmt(t.repay, credit))} ${shown(credit)}` },
						{ k: 'Due by', v: when(t.dueBy) },
						{ k: 'LTV', v: `${t.ltvPercent.toFixed(1)}%` }
					]}
				/>
			</div>
			<div class="text-muted" style="font-size:12px;margin-top:8px">
				{t.usd.borrowed.toFixed(2)} USD borrowed, {t.usd.collateral.toFixed(2)} USD collateral, at {d.hbarUsd.price} USD per HBAR.
			</div>

			<h6 style="margin:28px 0 10px">Before you sign</h6>
			<ul class="bullets">
				<li>
					Interest is {t.aprPercent}% a year, charged per minute. Repayment is all at once, any time before
					{when(t.dueBy)}.
				</li>
				<li>
					{coll.symbol === 'WHBAR'
						? 'Your HBAR is wrapped to WHBAR inside the loan.'
						: 'Your USDC is locked with a Hedera token allowance.'}
				</li>
				<li>
					There is no price-based liquidation: if you don't repay in time, the lender keeps the collateral and you keep
					what you borrowed.
				</li>
				<li>
					Your wallet will show the "Open the loan" step as raw contract data. The terms above are what that data
					encodes.
				</li>
			</ul>
		{/if}

		{#if wallet.sender && !wallet.account}
			<div class="blueprint panel" style="margin-top:28px">
				<Corners />
				<h3>No Hedera account yet</h3>
				<p class="text-muted" style="margin:0">
					Send this address testnet HBAR from
					<a href="https://portal.hedera.com/faucet" target="_blank" rel="noreferrer">portal.hedera.com/faucet</a>
					(paste the 0x address), then reload.
				</p>
			</div>
		{/if}

		<div class="cta-bar">
			{#if !wallet.sender}
				<button onclick={openConnect} class="btn btn-primary blueprint btn-big"><Corners />Connect wallet to borrow</button>
			{:else if !wallet.account}
				<button disabled class="btn btn-primary blueprint btn-big"><Corners />No Hedera account yet</button>
			{:else if !valid || !balances}
				<button disabled class="btn btn-primary blueprint btn-big"><Corners />Enter a valid amount</button>
			{:else}
				{#await balances}
					<button disabled class="btn btn-primary blueprint btn-big"><Corners />Reading your balances…</button>
				{:then [usdc, whbar]}
					{@const plan = planBorrow({ offer: o, amount, account: wallet.account, usdc, whbar, keepWhbar })}
					{#if 'error' in plan}
						<Problem>{cap(plan.error)}</Problem>
						<button disabled class="btn btn-primary blueprint btn-big"><Corners />Borrow {grouped(fmt(amount, credit))} {shown(credit)}</button>
					{:else}
						<button onclick={() => (sheet = true)} class="btn btn-primary blueprint btn-big">
							<Corners />Borrow {grouped(fmt(amount, credit))} {shown(credit)}
						</button>

						{#if sheet}
							<Sheet
								title={phase === 'done' ? 'Loan opened' : phase === 'review' || phase === 'starting' ? 'Review borrow' : phase === 'failed' ? 'A step failed' : 'Confirm in your wallet'}
								{locked}
								onclose={closeSheet}
							>
								{#if phase === 'done'}
									<p class="done">
										<span class="check"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg></span>
										{open ? `Loan #${open.id} is open. Repay by ${when(open.dueBy)}.` : notice}
									</p>
								{:else if phase === 'review' || phase === 'starting'}
									<div style="margin-top:8px">
										<Rows
											rows={[
												{ k: 'You get', v: `${grouped(fmt(amount, credit))} ${shown(credit)}` },
												{ k: 'You lock', v: `${grouped(fmt(t!.collateral, coll))} ${shown(coll)}` },
												{ k: 'Repay by', v: when(t!.dueBy) }
											]}
										/>
									</div>
									{#if credit.symbol === 'WHBAR'}
										<label class="keep"><input type="checkbox" bind:checked={keepWhbar} disabled={phase === 'starting'} /> Keep borrowed HBAR as WHBAR</label>
									{/if}
								{/if}

								{#if notice && phase !== 'done'}
									<div style="margin-top:14px"><Problem>{notice}</Problem></div>
								{/if}

								<p class="text-muted intro">
									{#if phase === 'review' || phase === 'starting'}
										Your wallet will ask you to confirm {plan.steps.length} transaction{plan.steps.length === 1 ? '' : 's'}:
									{:else if phase === 'running'}
										Approve each transaction in your wallet. Do not close this sheet.
									{:else if phase === 'pending'}
										A transaction was submitted but its result has not been seen yet. Check again before trying anything else.
									{/if}
								</p>
								<StepList
									{run}
									steps={plan.steps}
									onrecheck={async () => {
										if ((await run!.recheck()) === 'done') finished(o);
									}}
								/>

								{#if phase === 'review' || phase === 'starting'}
									<button onclick={() => start(amount)} disabled={phase === 'starting'} class="btn btn-primary blueprint btn-big" style="margin-top:20px">
										<Corners />{phase === 'starting' ? 'Checking the offer…' : 'Start'}
									</button>
								{:else if phase === 'failed'}
									<button onclick={() => tryAgain(o)} class="btn btn-primary blueprint btn-big" style="margin-top:20px"><Corners />Try again</button>
								{:else if phase === 'done' && open}
									<button
										onclick={() => {
											const id = String(open!.id);
											sheet = false;
											reset();
											goto(resolve('/loan/[id]', { id }));
										}}
										class="btn btn-primary blueprint btn-big"
										style="margin-top:20px"><Corners />Open loan #{open.id}</button
									>
								{/if}
							</Sheet>
						{/if}
					{/if}
				{:catch e}
					<Problem>{(e as Error).message}</Problem>
				{/await}
			{/if}
		</div>
	{/if}
{:catch e}
	<Problem>{(e as Error).message}</Problem>
	<button onclick={retry} class="btn btn-secondary" style="min-height:44px">Retry</button>
{/await}

<style>
	.amount {
		padding: 14px 16px 12px;
	}
	.amount-row {
		display: flex;
		align-items: baseline;
		gap: 10px;
	}
	.amount-row input {
		flex: 1;
		min-width: 0;
		border: 0;
		background: transparent;
		font-family: var(--font-heading);
		font-weight: 600;
		font-size: 48px;
		line-height: 1.1;
		letter-spacing: -0.015em;
		color: var(--color-text);
		padding: 0;
		outline-offset: 4px;
	}
	.amount-row .unit {
		font-family: var(--font-heading);
		font-weight: 600;
		font-size: 24px;
		color: var(--color-accent-700);
	}
	input[type='range'] {
		width: 100%;
		margin: 8px 0 0;
		height: 32px;
	}
	.ends {
		display: flex;
		justify-content: space-between;
		font-size: 12px;
	}
	.keep {
		display: flex;
		align-items: center;
		gap: 12px;
		min-height: 48px;
		margin-top: 6px;
		font-size: 14px;
		cursor: pointer;
	}
	.intro {
		font-size: 13px;
		margin: 14px 0 8px;
	}
	.intro:empty {
		display: none;
	}
	.done {
		font-size: 15px;
		margin: 8px 0 14px;
		display: flex;
		gap: 10px;
		align-items: flex-start;
	}
	.check {
		flex: none;
		width: 22px;
		height: 22px;
		margin-top: 1px;
		display: grid;
		place-items: center;
		background: var(--color-accent);
		color: var(--color-bg);
	}
</style>
