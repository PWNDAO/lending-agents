<script lang="ts">
	import { page } from '$app/state';
	import { encodeFunctionData } from 'viem';
	import { getLoan, repaymentAmount, usdcState, whbarBalance } from '#lib/chain.js';
	import { GAS, WHBAR, tokenAbi } from '#lib/config.js';
	import { fmt, planRepay, tokenByAddress } from '#lib/pwn.js';
	import { localDate } from '#lib/format.js';
	import { Run } from '#lib/runner.svelte.js';
	import { openConnect, wallet } from '#lib/wallet.svelte.js';
	import StepList from '#lib/StepList.svelte';

	const id = BigInt(page.params.id ?? '0');
	let keepWhbar = $state(false);
	let run = $state<Run | null>(null);
	let revision = $state(0); // bumped after a run so every read below is re-fetched
	let notice = $state<string | null>(null);

	// Each read depends on `revision`, so settling a step re-reads the loan from chain state.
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

	async function unwrap(amount: bigint) {
		if (!wallet.sender) return;
		run = new Run(wallet.sender);
		const r = await run.start([
			{
				kind: 'call',
				label: `Unwrap ${fmt(amount, WHBAR)} WHBAR to HBAR`,
				contract: WHBAR,
				data: encodeFunctionData({ abi: tokenAbi, functionName: 'withdraw', args: [amount] }),
				gas: GAS.withdraw
			}
		]);
		notice = r === 'done' ? 'Unwrapped into HBAR.' : null;
		revision++;
	}

	const symbolOf = (t: ReturnType<typeof tokenByAddress>) => (t?.symbol === 'WHBAR' ? 'HBAR' : 'USDC');
</script>

<h1>Loan #{page.params.id}</h1>
<p><a href="/borrow/loans">All loans</a></p>

{#await loan}
	<p class="muted">Reading the loan…</p>
{:then l}
	{#if l.status === 0}
		<p>This loan is repaid or closed.</p>
	{:else if l.status === 3}
		<p>Repaid; waiting for the lender to claim the repayment.</p>
	{:else if l.status === 4}
		<p>Defaulted: the lender can claim the collateral, and the loan can no longer be repaid.</p>
	{:else if l.status === 2}
		{@const credit = tokenByAddress(l.credit.assetAddress)}
		{@const coll = tokenByAddress(l.collateral.assetAddress)}
		{#if !credit || !coll}
			<p>Not a USDC/WHBAR loan.</p>
		{:else}
			{#await owed}
				<p class="muted">Reading the repayment amount…</p>
			{:then due}
				<p>
					You owe {fmt(due, credit)} {symbolOf(credit)} now (principal and interest so far; it grows every minute).
					Repay by {localDate(l.defaultTimestamp)} to get your {fmt(l.collateral.amount, coll)}
					{symbolOf(coll)} back.
				</p>

				{#if !wallet.sender}
					<p><button onclick={openConnect}>Connect the borrower wallet to repay</button></p>
				{:else if wallet.sender.evm.toLowerCase() !== l.borrower.toLowerCase()}
					<p class="muted">Only the borrower {l.borrower} can repay from this page.</p>
				{:else if wallet.account}
					{@const account = wallet.account}
					{@const sender = wallet.sender}
					{#if balances}
						{#await balances}
							<p class="muted">Reading your balances…</p>
						{:then b}
							{@const [usdc, whbar] = b}
							{@const plan = planRepay({ loan: l, due, account, evm: sender.evm, usdc, whbar, keepWhbar })}
							{#if 'error' in plan}
								<p class="error">{plan.error}</p>
							{:else}
								{#if coll.symbol === 'WHBAR'}
									<label><input type="checkbox" bind:checked={keepWhbar} /> Keep collateral as WHBAR</label>
								{/if}
								{#if !run}
									<button
										onclick={async () => {
											notice = null;
											run = new Run(sender);
											if ((await run.start(plan.steps)) === 'done') {
												notice = 'Repaid.';
												revision++;
											}
										}}
									>
										Repay {fmt(due, credit)} {symbolOf(credit)}
									</button>
								{:else if run.items.some((i) => i.status === 'failed')}
									<button onclick={() => (run = null)}>Try again</button>
								{/if}
							{/if}
						{/await}
					{/if}
				{/if}
			{/await}
		{/if}
	{:else}
		<p>Loan status {l.status}.</p>
	{/if}
{/await}

{#if notice}<p>{notice}</p>{/if}
{#if run}
	<StepList
		{run}
		onrecheck={async () => {
			if ((await run!.recheck()) === 'done') revision++;
		}}
	/>
{/if}

{#if held}
	{#await held then whbar}
		{#if whbar > 0n}
			<p>
				You hold {fmt(whbar, WHBAR)} WHBAR.
				<button onclick={() => unwrap(whbar)}>Unwrap to HBAR</button>
			</p>
		{/if}
	{/await}
{/if}
