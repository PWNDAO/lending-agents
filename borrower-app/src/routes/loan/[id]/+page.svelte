<script lang="ts">
	import { page } from '$app/state';
	import { encodeFunctionData } from 'viem';
	import { getLoan, repaymentAmount, usdcState, whbarBalance, type Loan } from '#lib/chain.js';
	import { GAS, HASHSCAN, LOAN, WHBAR, tokenAbi } from '#lib/config.js';
	import { fmt, planRepay, shown, tokenByAddress, type TokenState } from '#lib/pwn.js';
	import { grouped, timeLeft, when } from '#lib/format.js';
	import { loanStatus } from '#lib/status.js';
	import { Run } from '#lib/runner.svelte.js';
	import type { Step } from '#lib/steps.js';
	import { openConnect, wallet } from '#lib/wallet.svelte.js';
	import StepList from '#lib/StepList.svelte';
	import Corners from '#lib/ui/Corners.svelte';
	import Rows from '#lib/ui/Rows.svelte';
	import Sheet from '#lib/ui/Sheet.svelte';
	import Problem from '#lib/ui/Problem.svelte';

	const id = BigInt(page.params.id ?? '0');
	let revision = $state(0); // bumped after a run so every read below is re-fetched
	let now = $state(Date.now());

	// Each read depends on `revision`, so finishing a run re-reads the loan from chain state.
	const loan = $derived.by(() => {
		revision;
		return getLoan(id);
	});
	const owed = $derived.by(() => {
		revision;
		return repaymentAmount(id);
	});
	const balances = $derived.by(() => {
		revision;
		return wallet.sender && wallet.account
			? Promise.all([usdcState(wallet.account.id), whbarBalance(wallet.sender.evm)])
			: null;
	});
	const held = $derived.by(() => {
		revision;
		return wallet.sender ? whbarBalance(wallet.sender.evm) : null;
	});

	// Ticks the countdown. The owed amount is not re-read on a timer: a new promise would blank the page while it
	// loads, and the sheet's plan approves a margin over it anyway.
	$effect(() => {
		const t = setInterval(() => (now = Date.now()), 60_000);
		return () => clearInterval(t);
	});

	// The run sheet. Kept outside the loan's {#await} so that re-reading the loan (it is repaid now) does not unmount it.
	type Repay = { kind: 'repay'; loan: Loan; due: bigint; usdc: TokenState; whbar: bigint };
	type Unwrap = { kind: 'unwrap'; amount: bigint };
	let sheet = $state<Repay | Unwrap | null>(null);
	let keepWhbar = $state(false);
	let run = $state<Run | null>(null);

	const plan = $derived.by((): { steps: Step[] } | { error: string } | null => {
		if (!sheet || !wallet.sender || !wallet.account) return null;
		if (sheet.kind === 'unwrap')
			return {
				steps: [
					{
						kind: 'call',
						label: `Unwrap ${fmt(sheet.amount, WHBAR)} WHBAR to HBAR`,
						contract: WHBAR,
						data: encodeFunctionData({ abi: tokenAbi, functionName: 'withdraw', args: [sheet.amount] }),
						gas: GAS.withdraw
					}
				]
			};
		const { loan: l, due, usdc, whbar } = sheet;
		return planRepay({ loan: l, due, account: wallet.account, evm: wallet.sender.evm, usdc, whbar, keepWhbar });
	});

	const phase = $derived.by(() => {
		if (!run) return 'review';
		if (run.items.some((i) => i.status === 'failed')) return 'failed';
		if (run.items.some((i) => i.status === 'pending')) return 'pending';
		if (run.items.every((i) => i.status === 'done')) return 'done';
		return 'running';
	});

	async function start() {
		if (!wallet.sender || !plan || 'error' in plan) return;
		const r = (run = new Run(wallet.sender));
		await r.start(plan.steps);
	}

	// After a failure: steps already done (a repayLOAN, a wrap) are kept and only the rest is sent again. With nothing
	// done yet, the plan is rebuilt from the review.
	async function tryAgain() {
		if (run?.items.some((i) => i.status === 'done')) await run.resume();
		else run = null;
	}

	function closeSheet() {
		const finished = phase !== 'review';
		sheet = null;
		run = null;
		keepWhbar = false;
		if (finished) revision++; // something may have changed on chain, even if a later step failed
	}

	const symbol = (a: { assetAddress: string; amount: bigint }) => {
		const t = tokenByAddress(a.assetAddress);
		return t ? shown(t) : a.assetAddress;
	};
	const amountOf = (a: { assetAddress: string; amount: bigint }, max = 18) => {
		const t = tokenByAddress(a.assetAddress);
		return t ? grouped(fmt(a.amount, t), max) : String(a.amount);
	};
	const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
</script>

{#await loan}
	<p class="text-muted">Reading the loan…</p>
{:then l}
	{@const s = loanStatus(l.status)}
	<div class="tile-head" style="margin-bottom:6px">
		<span class="card-kicker">Loan #{page.params.id}</span>
		<span class={s.tag}>{s.label}</span>
	</div>

	{#if l.status === 2}
		{@const credit = tokenByAddress(l.credit.assetAddress)}
		{@const coll = tokenByAddress(l.collateral.assetAddress)}
		{@const dueAt = new Date(l.defaultTimestamp * 1000)}
		{#if !credit || !coll}
			<p>Not a USDC/WHBAR loan.</p>
		{:else}
			{#await owed}
				<p class="text-muted" style="margin-top:14px">Reading the repayment amount…</p>
			{:then due}
				<div class="label" style="margin-top:14px;font-size:12px">You owe now</div>
				<div class="hero">
					<span class="big">{grouped(fmt(due, credit), 4)}</span>
					<span class="unit">{shown(credit)}</span>
				</div>
				<p class="msg">
					Principal and interest so far; it grows every minute. Repay by {when(dueAt)} to get your
					{amountOf(l.collateral)} {shown(coll)} back.
				</p>

				{#if l.startTimestamp > 0}
					{@const pct = Math.min(100, Math.max(0, ((now / 1000 - l.startTimestamp) / (l.defaultTimestamp - l.startTimestamp)) * 100))}
					<div class="blueprint" style="padding:14px 16px;margin-bottom:24px">
						<Corners />
						<div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:10px">
							<span class="text-muted">Time left</span><span style="font-weight:500">{timeLeft(dueAt.getTime() - now)}</span>
						</div>
						<div class="bar" role="progressbar" aria-label="Loan term elapsed" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
							<div style="width:{pct}%"></div>
						</div>
						<div class="text-muted" style="display:flex;justify-content:space-between;font-size:11px;margin-top:6px">
							<span>Opened</span><span>Due</span>
						</div>
					</div>
				{/if}

				<Rows
					rows={[
						{ k: 'Borrowed', v: `${amountOf(l.credit)} ${shown(credit)}` },
						{ k: 'Collateral', v: `${amountOf(l.collateral)} ${shown(coll)}` },
						{ k: 'APR', v: `${l.accruingInterestAPR / 100}%` },
						...(l.startTimestamp > 0
							? [{ k: 'Term', v: `${Math.round((l.defaultTimestamp - l.startTimestamp) / 86400)} days` }]
							: []),
						{ k: 'Due by', v: when(dueAt) }
					]}
				/>
				<a href="{HASHSCAN}/contract/{LOAN.id}" target="_blank" rel="noreferrer" class="scan">
					Loan contract on HashScan
					<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 7h10v10M7 17 17 7" /></svg>
				</a>

				<div class="cta-bar">
					{#if !wallet.sender}
						<button onclick={openConnect} class="btn btn-primary blueprint btn-big"><Corners />Connect wallet to repay</button>
					{:else if wallet.sender.evm.toLowerCase() !== l.borrower.toLowerCase()}
						<p class="text-muted" style="font-size:13px;overflow-wrap:anywhere">Only the borrower {l.borrower} can repay from this page.</p>
						<button disabled class="btn btn-primary blueprint btn-big"><Corners />Repay {grouped(fmt(due, credit), 4)} {shown(credit)}</button>
					{:else if !wallet.account}
						<button disabled class="btn btn-primary blueprint btn-big"><Corners />No Hedera account yet</button>
					{:else if balances}
						{#await balances}
							<button disabled class="btn btn-primary blueprint btn-big"><Corners />Reading your balances…</button>
						{:then [usdc, whbar]}
							{@const check = planRepay({ loan: l, due, account: wallet.account, evm: wallet.sender.evm, usdc, whbar, keepWhbar: false })}
							{#if 'error' in check}<Problem>{cap(check.error)}</Problem>{/if}
							<button
								onclick={() => (sheet = { kind: 'repay', loan: l, due, usdc, whbar })}
								disabled={'error' in check}
								class="btn btn-primary blueprint btn-big"
							>
								<Corners />Repay {grouped(fmt(due, credit), 4)} {shown(credit)}
							</button>
						{:catch e}
							<Problem>{(e as Error).message}</Problem>
						{/await}
					{/if}
				</div>
			{:catch e}
				<Problem>{(e as Error).message}</Problem>
			{/await}
		{/if}
	{:else}
		<div class="hero" style="margin-top:14px">
			<span class="big" style="font-size:44px">{l.status === 4 ? 'Defaulted' : l.status === 3 ? 'Repaid' : 'Closed'}</span>
		</div>
		<p class="msg">
			{#if l.status === 0}
				This loan is repaid or closed. The collateral went back to the borrower, or to the lender if it defaulted.
			{:else if l.status === 3}
				Repaid. Your collateral is back; the lender has yet to claim the repayment.
			{:else if l.status === 4}
				The due date passed without repayment. The lender can claim the collateral, and the loan can no longer be
				repaid. You keep what you borrowed.
			{:else}
				Loan status {l.status}.
			{/if}
		</p>
		{#if l.status !== 0}
			<Rows
				rows={[
					{ k: 'Borrowed', v: `${amountOf(l.credit)} ${symbol(l.credit)}` },
					{ k: 'Collateral', v: `${amountOf(l.collateral)} ${symbol(l.collateral)}` },
					{ k: l.status === 4 ? 'Was due' : 'Due by', v: when(new Date(l.defaultTimestamp * 1000)) }
				]}
			/>
		{/if}
		<a href="{HASHSCAN}/contract/{LOAN.id}" target="_blank" rel="noreferrer" class="scan">
			Loan contract on HashScan
			<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 7h10v10M7 17 17 7" /></svg>
		</a>
	{/if}
{:catch e}
	<Problem>{(e as Error).message}</Problem>
{/await}

{#if held}
	{#await held then whbar}
		{#if whbar > 0n}
			<div class="blueprint panel" style="margin-top:28px">
				<Corners />
				<h3>You hold {grouped(fmt(whbar, WHBAR), 4)} WHBAR</h3>
				<p class="text-muted">Unwrap it to spend it as HBAR.</p>
				<button
					onclick={() => {
						sheet = { kind: 'unwrap', amount: whbar };
						void start();
					}}
					class="btn btn-secondary"
					style="min-height:44px">Unwrap to HBAR</button
				>
			</div>
		{/if}
	{/await}
{/if}

{#if sheet}
	{@const repay = sheet.kind === 'repay' ? sheet : null}
	<Sheet
		title={phase === 'done'
			? repay ? 'Loan repaid' : 'Unwrapped'
			: phase === 'review'
				? 'Review repayment'
				: phase === 'failed'
					? 'A step failed'
					: 'Confirm in your wallet'}
		locked={phase === 'running'}
		onclose={closeSheet}
	>
		{#if phase === 'done'}
			<p class="done">
				<span class="check"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg></span>
				{repay ? 'Repaid. Your collateral is back in your wallet.' : 'Unwrapped into HBAR.'}
			</p>
		{:else if phase === 'review' && repay}
			{@const credit = tokenByAddress(repay.loan.credit.assetAddress)!}
			{@const coll = tokenByAddress(repay.loan.collateral.assetAddress)!}
			<div style="margin-top:8px">
				<Rows
					rows={[
						{ k: 'You pay', v: `${grouped(fmt(repay.due, credit))} ${shown(credit)}` },
						{ k: 'You get back', v: `${amountOf(repay.loan.collateral)} ${shown(coll)}` }
					]}
				/>
			</div>
			{#if coll.symbol === 'WHBAR'}
				<label class="keep"><input type="checkbox" bind:checked={keepWhbar} /> Keep collateral as WHBAR</label>
			{/if}
		{/if}

		{#if plan && 'error' in plan}
			<div style="margin-top:14px"><Problem>{cap(plan.error)}</Problem></div>
		{:else if plan}
			<p class="text-muted intro">
				{#if phase === 'review'}
					Your wallet will ask you to confirm {plan.steps.length} transaction{plan.steps.length === 1 ? '' : 's'}:
				{:else if phase === 'running'}
					Approve each transaction in your wallet. Do not close this sheet.
				{:else if phase === 'pending'}
					A transaction was submitted but its result has not been seen yet. Check again before trying anything else.
				{/if}
			</p>
			<StepList {run} steps={plan.steps} onrecheck={() => void run?.recheck()} />
			{#if phase === 'review'}
				<button onclick={start} class="btn btn-primary blueprint btn-big" style="margin-top:20px"><Corners />Start repayment</button>
			{:else if phase === 'failed'}
				<button onclick={tryAgain} class="btn btn-primary blueprint btn-big" style="margin-top:20px"><Corners />Try again</button>
			{:else if phase === 'done'}
				<button onclick={closeSheet} class="btn btn-primary blueprint btn-big" style="margin-top:20px"><Corners />Done</button>
			{/if}
		{/if}
	</Sheet>
{/if}

<style>
	.hero {
		display: flex;
		align-items: baseline;
		gap: 10px;
		margin: 2px 0 8px;
		flex-wrap: wrap;
	}
	.hero .big {
		font-family: var(--font-heading);
		font-weight: 600;
		font-size: 56px;
		line-height: 1.05;
		letter-spacing: -0.015em;
		font-variant-numeric: tabular-nums;
	}
	.hero .unit {
		font-family: var(--font-heading);
		font-weight: 600;
		font-size: 24px;
		color: var(--color-accent-700);
	}
	.msg {
		font-size: 14px;
		margin: 0 0 20px;
		max-width: 40ch;
	}
	.bar {
		height: 6px;
		border: 1px solid var(--color-divider);
	}
	.bar > div {
		height: 100%;
		background: var(--color-accent);
	}
	.scan {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		margin-top: 16px;
		font-size: 13px;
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
