<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { openConnect, wallet } from '#lib/wallet.svelte.js';
	import {
		buildElasticOffer,
		lendState,
		planLend,
		publishOffer,
		shownToken,
		signOffer,
		termsOf,
		termsProblem,
		makeProposalStep,
		unsignedOffer,
		type LendTerms,
		type SignedOffer
	} from '#lib/lend.js';
	import { Run } from '#lib/runner.svelte.js';
	import { fmt, tokenOf, parseAmount } from '#lib/pwn.js';
	import { grouped } from '#lib/format.js';
	import Corners from '#lib/ui/Corners.svelte';
	import Problem from '#lib/ui/Problem.svelte';
	import StepList from '#lib/StepList.svelte';

	// A lender picks terms, signs with their own wallet, and the signed offer goes to the HCS topic via the gateway
	// relay. Nothing here holds a key: the signature is the offer, and the gateway only pays the topic fee.

	// The form is prefilled from the link, so an agent that decided the terms hands the human a URL instead of a
	// manual-entry task: /ui/#/lend?credit=WBAR... Under hash routing the query lives inside the hash, so it is
	// read from there (the offer page does the same), with a plain query as a fallback.
	const q = new URLSearchParams(page.url.hash.split('?')[1] ?? '');
	const param = (k: string) => page.url.searchParams.get(k) ?? q.get(k);
	const num = (k: string, d: string) => param(k) ?? d;

	const token = (v: string | null, d: 'USDC' | 'WHBAR'): 'USDC' | 'WHBAR' =>
		v?.toUpperCase() === 'HBAR' || v?.toUpperCase() === 'WHBAR' ? 'WHBAR' : v?.toUpperCase() === 'USDC' ? 'USDC' : d;

	const form = $state<LendTerms>({
		credit: token(param('credit'), 'USDC'),
		collateral: token(param('collateral'), 'WHBAR'),
		collateralPerCredit: num('perCredit', '25'),
		minCredit: num('min', '1'),
		limit: num('limit', '20'),
		aprPercent: num('apr', '10'),
		durationSec: Number(num('days', '3')) * 86_400,
		validSec: Number(num('validHours', '24')) * 3600
	});
	// Set when the link came from an agent: the page says so, so the human knows the terms are proposed, not guessed.
	const fromLink = $derived([...q.keys(), ...page.url.searchParams.keys()].some((k) => k !== ''));

	let busy = $state(false);
	let error = $state<string | null>(null);
	let published = $state<{ seq: number; url: string } | null>(null);
	let signed = $state<{ offer: SignedOffer; rationale: string } | null>(null);
	let prep = $state<{ steps: import('#lib/steps.js').Step[] } | null>(null);
	let prepError = $state<string | null>(null);
	let run = $state<Run | null>(null);
	// The steps the current run is executing, so the step list follows the run (prep, then makeProposal), not the plan.
	let runSteps = $state<import('#lib/steps.js').Step[]>([]);
	// An ED25519 wallet cannot sign; it records the offer on-chain with makeProposal instead.
	let onchainPath = $state(false);

	const creditToken = $derived(tokenOf(form.credit));
	const evm = $derived(wallet.sender?.evm ?? null);
	// A WalletConnect signer has no ECDSA path (see lend.ts), so the page says so before the user fills a form.
	const canSign = $derived(!!wallet.sender?.signTypedData);
	// Either route can publish: a signature, or an on-chain makeProposal. The form is shown for both.
	const canLend = $derived(canSign || onchainPath);

	// The offer is only takeable if the wallet can back it: USDC needs an HTS association, HBAR must be wrapped into
	// WHBAR, and PWN needs an allowance. planLend returns those as real steps, so the page performs them instead of
	// describing them and publishing a dud.
	// Each call is numbered and only the latest may write: typing 2 then 20 starts two reads, and the one for 2 must
	// not land last and describe the wrong limit. A failed read is shown, not left as "Reading your account…".
	let prepCall = 0;
	async function refreshPrep() {
		const call = ++prepCall;
		prep = null;
		prepError = null;
		if (!evm || !wallet.account || termsProblem(form)) return;
		try {
			const state = await lendState(wallet.account, form.credit);
			if (call !== prepCall) return;
			const plan = planLend({ terms: form, ...state });
			if ('error' in plan) prepError = plan.error;
			else prep = { steps: plan.steps };
		} catch (e) {
			if (call === prepCall) prepError = `Could not read your account: ${(e as Error).message}. Change a field or reconnect to retry.`;
		}
	}

	onMount(() => {
		void refreshPrep();
	});
	// Terms changed, or a prep step finished: re-read what the wallet now holds.
	$effect(() => {
		void form.limit, form.credit;
		void refreshPrep();
	});

	// Prepare the wallet (associate, wrap, approve), then sign and publish. A failed prep step stops here: an offer
	// the proposer cannot back is rejected by every verifier, so publishing it would only mislead borrowers.
	async function prepare(terms: LendTerms, account: NonNullable<typeof wallet.account>, sender: NonNullable<typeof wallet.sender>) {
		const state = await lendState(account, terms.credit);
		const plan = planLend({ terms, ...state });
		if ('error' in plan) return void (prepError = plan.error), false;
		if (!plan.steps.length) return true;
		const r = (run = new Run(sender));
		runSteps = plan.steps;
		const out = await r.start(plan.steps);
		await refreshPrep();
		return out === 'done';
	}

	async function submit() {
		const { sender, account } = wallet;
		if (!sender?.evm || !account?.evm || sender.evm.toLowerCase() !== account.evm.toLowerCase() || signed) return;
		const termsToPublish = { ...form };
		busy = true;
		error = null;
		published = null;
		try {
			if (!(await prepare(termsToPublish, account, sender))) return;
			const now = Math.floor(Date.now() / 1000);
			const why = rationale(termsToPublish);
			const proposal = await buildElasticOffer(sender.evm, termsToPublish, now);
			const terms = termsOf(proposal, termsToPublish);
			let offer;
			if (sender.signTypedData) {
				// ECDSA wallet: the signature is the offer.
				offer = await signOffer({ signer: sender, proposal, terms, rationale: why });
			} else {
				// ED25519 wallet: record the proposal on-chain, then publish it unsigned. PWN checks proposalsMade
				// before any signature, so a borrower's createLOAN accepts it with no signature at all.
				const step = makeProposalStep(proposal as never);
				const r = new Run(sender);
				run = r;
				runSteps = [step];
				if ((await r.start([step])) !== 'done') return;
				offer = await unsignedOffer(proposal as never, terms);
			}
			signed = { offer, rationale: why };
			await sendOffer();
		} catch (e) {
			error = (e as Error).message;
		} finally {
			busy = false;
		}
	}

	async function sendOffer() {
		if (!signed) return;
		busy = true;
		error = null;
		try {
			const res = await publishOffer(signed.offer, signed.rationale);
			published = { seq: res.seq, url: res.url };
			signed = null;
		} catch (e) {
			error = (e as Error).message;
		} finally {
			busy = false;
		}
	}

	const rationale = (terms: LendTerms) =>
		`Lend ${terms.minCredit}–${terms.limit} ${shownToken(terms.credit)} against ${terms.collateralPerCredit} ` +
		`${shownToken(terms.collateral)} per ${shownToken(terms.credit)} at ${terms.aprPercent}% APR for ${Math.round(terms.durationSec / 86_400)} days. ` +
		`Published from the borrower app with the lender's own wallet.`;

	// All the numbers, checked as they are typed: a cleared validity would make the offer expire on arrival, and a
	// non-numeric APR only fails at the wallet prompt, after the whole form is filled.
	const inputProblem = $derived(termsProblem(form));
	const canPublish = $derived(
		prep !== null && prepError === null && inputProblem === null && parseAmount(form.limit, creditToken.decimals) !== null
	);
</script>

<h1 class="page-title" style="margin-bottom:6px">Lend</h1>
{#if fromLink}
	<p class="text-muted" style="margin:0 0 20px">
		These terms were chosen for you — from the link you followed. Check them, then connect a wallet and publish.
		Nothing is sent until you approve it in your wallet.
	</p>
{:else}
	<p class="text-muted" style="margin:0 0 20px">
		Publish an offer borrowers can take. You sign it with your own wallet — the app never holds a key — and it is
		published to the offers topic so any borrower or agent can verify and accept it.
	</p>
{/if}

{#if !wallet.sender}
	<div class="blueprint panel">
		<Corners />
		<h3>Connect a lender wallet</h3>
		<p class="text-muted" style="margin:0 0 16px">
			The offer is signed by the connected address, which becomes the proposer on every loan it funds.
		</p>
		<button onclick={openConnect} class="btn btn-primary blueprint" style="min-height:48px;width:100%">
			<Corners />Connect wallet
		</button>
	</div>
{:else if !canLend}
	<div class="blueprint panel">
		<Corners />
		<h3>This wallet signs differently</h3>
		<p class="text-muted" style="margin:0 0 16px">
			An ED25519 Hedera account has no ECDSA key to sign an offer with, so it records the offer on-chain instead:
			<code>makeProposal</code>. You approve that one transaction in your wallet and borrowers can take the offer
			exactly as if it were signed. No key is exported, and nothing here holds one.
		</p>
		<button onclick={() => (onchainPath = true)} class="btn btn-primary blueprint" style="min-height:48px;width:100%">
			<Corners />Record the offer on-chain instead
		</button>
	</div>
{:else}
	<div class="blueprint panel">
		<Corners />
		<h3>Terms</h3>
		<div class="grid">
			<label>
				<span class="card-kicker">You lend</span>
				<select bind:value={form.credit}>
					<option value="USDC">USDC</option>
					<option value="WHBAR">HBAR</option>
				</select>
			</label>
			<label>
				<span class="card-kicker">You take as collateral</span>
				<select bind:value={form.collateral}>
					<option value="WHBAR">HBAR</option>
					<option value="USDC">USDC</option>
				</select>
			</label>
			<label>
				<span class="card-kicker">{shownToken(form.collateral)} per {shownToken(form.credit)}</span>
				<input type="text" inputmode="decimal" bind:value={form.collateralPerCredit} />
			</label>
			<label>
				<span class="card-kicker">APR %</span>
				<input type="text" inputmode="decimal" bind:value={form.aprPercent} />
			</label>
			<label>
				<span class="card-kicker">Smallest loan ({shownToken(form.credit)})</span>
				<input type="text" inputmode="decimal" bind:value={form.minCredit} />
			</label>
			<label>
				<span class="card-kicker">Total limit ({shownToken(form.credit)})</span>
				<input type="text" inputmode="decimal" bind:value={form.limit} />
			</label>
			<label>
				<span class="card-kicker">Term (days)</span>
				<input
					type="number"
					min="1"
					value={Math.round(form.durationSec / 86_400)}
					oninput={(e) => (form.durationSec = Number((e.currentTarget as HTMLInputElement).value) * 86_400)}
				/>
			</label>
			<label>
				<span class="card-kicker">Offer valid (hours)</span>
				<input
					type="number"
					min="1"
					value={Math.round((form.validSec ?? 86_400) / 3600)}
					oninput={(e) => (form.validSec = Number((e.currentTarget as HTMLInputElement).value) * 3600)}
				/>
			</label>
		</div>
	</div>

	<div class="blueprint panel" style="margin-top:16px">
		<Corners />
		<h3>Before you sign</h3>
		{#if inputProblem}
			<p class="error" style="margin:0">{inputProblem}</p>
		{:else if prepError}
			<p class="text-muted" style="margin:0">{prepError}</p>
		{:else if !prep}
			<p class="text-muted" style="margin:0">Reading your account…</p>
		{:else}
			{@const total = prep.steps.length + (canSign ? 0 : 1)}
			{#if total === 0}
				<p class="text-muted" style="margin:0">
					Your wallet already holds and has approved the credit. Signing publishes the offer immediately.
				</p>
			{:else}
				<p class="text-muted" style="margin:0 0 12px">
					{canSign ? 'Signing' : 'Publishing'} will first ask your wallet for {total} step{total === 1 ? '' : 's'} —
					nothing is published until they succeed:
				</p>
				<ol style="margin:0;padding-left:18px;font-size:13px">
					{#each prep.steps as step}
						<li style="margin-bottom:6px">{step.label}</li>
					{/each}
					{#if !canSign}
						<li style="margin-bottom:6px">Record the offer on-chain (makeProposal), in place of a signature</li>
					{/if}
				</ol>
			{/if}
		{/if}
		{#if run}
			<div style="margin-top:14px"><StepList {run} steps={runSteps} /></div>
		{/if}
		<p class="text-muted" style="margin:12px 0 0;font-size:13px">
			There is no price-based liquidation: if a borrower does not repay before the term, you can claim the
			collateral. Repaying does not free the shared limit again.
		</p>
	</div>

	<button
		onclick={submit}
		disabled={busy || !!signed || !canPublish}
		class="btn btn-primary blueprint"
		style="min-height:52px;width:100%;margin-top:16px">
		<Corners />{busy ? 'Signing and publishing…' : 'Sign and publish offer'}
	</button>

	{#if error}
		<div style="margin-top:14px"><Problem>{error}</Problem></div>
	{/if}

	{#if published}
		<div class="blueprint panel" style="margin-top:16px">
			<Corners />
			<h3>Offer #{published.seq} is live</h3>
			<p class="text-muted" style="margin:0 0 14px">Any borrower can now verify it and take a loan.</p>
			<!-- In-app route, so it opens in this build (local, single file or hosted); published.url is the shareable link. -->
			<a href={resolve('/offer/[seq]', { seq: String(published.seq) })} class="btn btn-secondary" style="min-height:44px;width:100%"
				>Open offer #{published.seq}</a
			>
			<a href={resolve('/')} class="btn btn-ghost" style="min-height:44px;width:100%;margin-top:8px"
				>See offers borrowers see</a
			>
		</div>
	{:else if signed}
		<div class="blueprint panel" style="margin-top:16px">
			<Corners />
			<h3>Offer ready to publish</h3>
			<p class="text-muted" style="margin:0 0 10px;font-size:13px">Retry publishing this offer without approving it again.</p>
			<button onclick={sendOffer} disabled={busy} class="btn btn-secondary">Retry publishing</button>
			<button onclick={() => (signed = null)} disabled={busy} class="btn btn-ghost">Dismiss</button>
		</div>
	{/if}
{/if}

<style>
	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
		gap: 12px;
		margin-top: 10px;
	}
	label {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	input,
	select {
		min-height: 44px;
		padding: 0 10px;
		font: inherit;
		color: inherit;
		background: transparent;
		border: 1px solid var(--color-border, currentColor);
		border-radius: 4px;
	}
</style>
