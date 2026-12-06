// Publish a PWN v1.3 elastic offer from the browser: the lender's own wallet signs it, nothing is custodied.
//
// The hard constraints, established from the deployed contracts rather than assumed:
//   - The offer signature is EIP-712 over proposalHash. The domain is "PWNSimpleLoanElasticProposal" v"1.1", not the
//     loan contract's 1.3, and three fields are packed. scripts/lib/proposal-712.mjs holds that and a test pins it
//     against getProposalHash() on-chain.
//   - PWN checks the proposer's signature with PWNSignatureChecker.isValidSignatureNow, so the proposer must be a
//     wallet's ECDSA address. A browser wallet has one; a Hedera ED25519 key does not.
//   - HCS publishing is a NATIVE Hedera transaction. An EOA's EVM address is not a submit key on the topic and there
//     is no EVM route to HCS submit, so the signed envelope is relayed by the gateway (POST /v1/offers), which pays
//     the topic fee. The topic has no submit key, so the relay is convenience, not authority: the signature is what
//     makes the offer valid, and anyone can verify or re-publish it.
import { encodeFunctionData, keccak256, parseAbi, toHex } from 'viem';
import { ELASTIC, ELASTIC_ID, GAS, GATEWAY, HBAR_FEE_RESERVE, LOAN, USDC, WHBAR, creditAbi, elasticAbi, loanAbi, tokenAbi } from './config.js';
import { publicClient, usdcState } from './chain.js';
import { proposalTypedData } from '../../../scripts/lib/proposal-712.mjs';
import type { Account, Hex, Step } from './steps.js';

// borrower-kit/abi.json is a curated subset. These three declarations are the ones the app needs but it omits:
// getLenderSpecHash (every offer), makeProposal and proposalsMade (the ED25519 path). Inlined rather than widening a
// shared ABI every consumer reads, and proven correct by the tests that call the deployed contract.
const LENDER_SPEC_ABI = parseAbi([
	'function getLenderSpecHash((address sourceOfFunds) lenderSpec) view returns (bytes32)'
]);
const ELASTIC_ABI = parseAbi([
	'function makeProposal((uint8 collateralCategory, address collateralAddress, uint256 collateralId, bool checkCollateralStateFingerprint, bytes32 collateralStateFingerprint, address creditAddress, uint256 creditPerCollateralUnit, uint256 minCreditAmount, uint256 availableCreditLimit, bytes32 utilizedCreditId, uint256 fixedInterestAmount, uint24 accruingInterestAPR, uint32 durationOrDate, uint40 expiration, address allowedAcceptor, address proposer, bytes32 proposerSpecHash, bool isOffer, uint256 refinancingLoanId, uint256 nonceSpace, uint256 nonce, address loanContract) proposal) returns (bytes32)',
	'function proposalsMade(bytes32) view returns (bool)'
]);

export type LendTerms = {
	credit: 'USDC' | 'WHBAR';
	collateral: 'USDC' | 'WHBAR';
	collateralPerCredit: string; // whole collateral tokens per whole credit token, e.g. "25"
	minCredit: string; // whole credit tokens, the smallest loan the offer will fund
	limit: string; // whole credit tokens, the shared ceiling across all takes
	aprPercent: string; // e.g. "10"
	durationSec: number;
	validSec?: number; // how long the offer can be accepted; default 1 day
};

export type SignedOffer = {
	proposal: Record<string, unknown>;
	proposalHash: Hex;
	signature: Hex; // empty when the offer was made on-chain instead (see makeProposalStep)
	terms: Record<string, unknown>;
	published?: { seq: number; topic: string };
};

// PWN checks `proposalsMade[proposalHash]` first and only falls back to the ECDSA signature when it is false
// (PWNSimpleLoanProposal.sol:266-272). So an account with no ECDSA key - an ED25519 Hedera account, HashPack or
// Kabila - can still lend: it records the proposal on-chain with makeProposal, and borrowers accept it unsigned.
// _makeProposal requires msg.sender == proposal.proposer (PWNSimpleLoanProposal.sol:215-221), which is why the
// proposer must be the address the EVM reports for this account, not the account id.

const tokenOf = (s: 'USDC' | 'WHBAR') => (s === 'USDC' ? USDC : WHBAR);
export const shownToken = (s: 'USDC' | 'WHBAR') => (s === 'WHBAR' ? 'HBAR' : 'USDC');

// The contract refuses a term shorter than MIN_LOAN_DURATION (600 s on testnet) and an APR above
// MAX_ACCRUING_INTEREST_APR (16_000_000, two decimals). Mirroring them here keeps the wallet prompt from opening
// for terms the chain would reject anyway.
export const MIN_TERM_SEC = 600;
export const MAX_APR_PERCENT = 160_000;

/** A decimal input as a number, or a message. `Number('')` and `Number('abc')` are the dangerous cases: the first
 *  is 0 and would make an offer expire immediately, the second is NaN and only fails at the wallet prompt. */
export const decimal = (raw: string, label: string, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}): number | string => {
	if (!/^\d+(\.\d+)?$/.test(raw)) return `${label} must be a number, e.g. 10`;
	const n = Number(raw);
	if (!Number.isFinite(n)) return `${label} must be a number, e.g. 10`;
	if (n < min) return `${label} must be at least ${min}`;
	if (n > max) return `${label} must be at most ${max}`;
	return n;
};

/**
 * Every field the offer's numbers come from, checked together. Returns the messages to show instead of publishing,
 * so a bad input is caught while typing rather than at the signature prompt or on-chain.
 */
export function termsProblem(t: LendTerms): string | null {
	const checks: [string, string, { min?: number; max?: number }][] = [
		['collateralPerCredit', 'Collateral per credit', { min: Number.MIN_VALUE }],
		['aprPercent', 'APR %', { min: 0, max: MAX_APR_PERCENT }],
		['minCredit', 'Smallest loan', { min: 0 }],
		['limit', 'Total limit', { min: 0 }]
	];
	for (const [key, label, range] of checks) {
		const v = decimal(t[key as 'collateralPerCredit' | 'aprPercent' | 'minCredit' | 'limit'], label, range);
		if (typeof v === 'string') return v;
	}
	const min = Number(t.minCredit);
	const limit = Number(t.limit);
	if (min <= 0) return 'The smallest loan must be greater than 0';
	if (limit < min) return 'The total limit cannot be less than the smallest loan';
	if (!Number.isFinite(t.durationSec) || t.durationSec < MIN_TERM_SEC)
		return `The term must be at least ${MIN_TERM_SEC / 60} minutes`;
	if (!Number.isFinite(t.validSec) || (t.validSec ?? 0) < 60)
		return 'The offer must stay valid for at least 1 minute';
	return null;
}

const units = (whole: string, decimals: number): bigint => {
	const [i, f = ''] = whole.split('.');
	if (!/^\d+$/.test(i || '0') || !/^\d*$/.test(f) || f.length > decimals)
		throw new Error(`${whole} is not a valid ${decimals}-decimal amount`);
	return BigInt((i || '0') + f.padEnd(decimals, '0'));
};

/**
 * The proposal the lender signs, matching PWNSimpleLoanElasticProposal.Proposal and scripts/lib/pwn.mjs
 * buildElasticOffer. Pure enough to test: pass `now` to pin the timestamps.
 */
export async function buildElasticOffer(proposer: Hex, t: LendTerms, now: number) {
	const problem = termsProblem(t);
	if (problem) throw new Error(problem);
	const credit = tokenOf(t.credit);
	const collateral = tokenOf(t.collateral);

	// creditPerCollateralUnit = credit-units-per-token * 1e38 / collateral-units-per-token. With 25 WHBAR per USDC
	// and the tokens' own decimals, this is the same integer pwn.mjs computes.
	const perCredit = units(t.collateralPerCredit, collateral.decimals);
	if (perCredit === 0n) throw new Error('collateral per credit must be greater than 0');
	const cpcu = (10n ** BigInt(credit.decimals) * 10n ** 38n) / perCredit;

	const nonce = BigInt(toHex(crypto.getRandomValues(new Uint8Array(16))));
	return {
		collateralCategory: 0,
		collateralAddress: collateral.address,
		collateralId: 0n,
		checkCollateralStateFingerprint: false,
		collateralStateFingerprint: `0x${'0'.repeat(64)}` as Hex,
		creditAddress: credit.address,
		creditPerCollateralUnit: cpcu,
		minCreditAmount: units(t.minCredit, credit.decimals),
		availableCreditLimit: units(t.limit, credit.decimals),
		// Names the shared-credit bucket. One per offer, so two offers never share a limit.
		utilizedCreditId: keccak256(toHex(nonce, { size: 32 })),
		fixedInterestAmount: 0n,
		accruingInterestAPR: Math.round(Number(t.aprPercent) * 100), // safe: termsProblem checked it
		durationOrDate: Math.round(t.durationSec),
		expiration: BigInt(now + (t.validSec ?? 86_400)), // termsProblem rejects a missing/short validity
		allowedAcceptor: `0x${'0'.repeat(40)}` as Hex,
		proposer,
		// borrower-kit/abi.json is a curated subset and has no getLenderSpecHash, so the app cannot read it through
		// loanAbi. The one declaration it needs is inlined rather than widening that shared ABI for every consumer.
		// The value is address-derived: it must be computed from the same address the EVM will report as msg.sender.
		proposerSpecHash: (await publicClient.readContract({
			address: LOAN.address,
			abi: LENDER_SPEC_ABI,
			functionName: 'getLenderSpecHash',
			args: [{ sourceOfFunds: proposer }]
		})) as Hex,
		isOffer: true,
		refinancingLoanId: 0n,
		nonceSpace: 0n,
		nonce,
		loanContract: LOAN.address
	};
}

/** The typed data the wallet signs. The contract's own getProposalHash is the authority; proposal-712.test.mjs pins it. */
export const typedDataFor = (proposal: Record<string, unknown>) =>
	proposalTypedData({ chainId: 296, verifyingContract: ELASTIC }, proposal);

/** Human-readable terms, the same shape docs/offer-format.md describes. Informational: trust the proposal. */
export const termsOf = (proposal: Record<string, unknown>, t: LendTerms) => ({
	credit: { symbol: t.credit, min: t.minCredit, limit: t.limit },
	collateral: { symbol: t.collateral, perCredit: t.collateralPerCredit },
	aprPercent: t.aprPercent,
	durationSec: t.durationSec,
	expiresAt: Number(proposal.expiration)
});

/**
 * Sign the offer with the connected wallet, then hand the envelope to the gateway to publish on HCS.
 * Returns the proposal, its hash and signature even when publishing fails: the signature is the offer, and the
 * caller can retry the publish or paste the JSON anywhere.
 */
export async function signOffer({
	signer,
	proposal,
	terms,
	rationale
}: {
	signer: { evm: Hex; signTypedData?: (t: ReturnType<typeof typedDataFor>) => Promise<Hex> };
	proposal: Record<string, unknown>;
	terms: Record<string, unknown>;
	rationale: string;
}): Promise<SignedOffer> {
	if (String(proposal.proposer).toLowerCase() !== signer.evm.toLowerCase())
		throw new Error('the connected wallet is not the proposer of this offer');
	if (!signer.signTypedData)
		throw new Error('This wallet cannot sign EIP-712. Use makeProposalStep() to record the offer on-chain instead.');

	const typed = typedDataFor(proposal);
	const signature = await signer.signTypedData(typed);
	const proposalHash = await proposalHashOf(proposal);
	return { proposal: jsonProposal(proposal), proposalHash, signature, terms };
}

export const proposalHashOf = async (proposal: Record<string, unknown>): Promise<Hex> =>
	(await publicClient.readContract({
		address: ELASTIC,
		abi: elasticAbi,
		functionName: 'getProposalHash',
		args: [proposal as never]
	})) as Hex;

const jsonProposal = (proposal: Record<string, unknown>) =>
	JSON.parse(JSON.stringify(proposal, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));

/**
 * The unsigned envelope for an offer that was recorded with makeProposal. The signature field is empty on purpose:
 * PWN never reads it once proposalsMade[hash] is true, and a fabricated one would be a lie about who authorised it.
 */
export async function unsignedOffer(proposal: Record<string, unknown>, terms: Record<string, unknown>): Promise<SignedOffer> {
	const proposalHash = await proposalHashOf(proposal);
	if (!(await isMadeOnChain(proposalHash)))
		throw new Error('the offer is not recorded on-chain yet: run makeProposal first');
	return { proposal: jsonProposal(proposal), proposalHash, signature: '0x' as Hex, terms };
}

/** Ask the gateway to publish the signed offer. The gateway pays the HCS fee; it cannot alter a valid signature. */
export async function publishOffer(offer: SignedOffer, rationale: string): Promise<{ seq: number; topic: string; url: string }> {
	const r = await fetch(`${GATEWAY}/v1/offers`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			v: 1,
			type: 'pwn.offer',
			chainId: 296,
			loanContract: LOAN.address,
			proposalContract: ELASTIC,
			proposal: offer.proposal,
			proposalHash: offer.proposalHash,
			signature: offer.signature,
			terms: offer.terms,
			rationale
		})
	});
	const body = await r.json().catch(() => ({}));
	if (!r.ok) throw new Error(body.error ?? `publish failed (${r.status})`);
	return { seq: body.seq, topic: body.topic, url: `${GATEWAY}/offer/${body.seq}` };
}

export type LendPrep = {
	steps: Step[];
	// What the offer actually needs vs what the wallet can back after the prep steps, in credit units.
	need: bigint;
	have: bigint;
	associated: boolean;
};

/**
 * The on-chain steps a lender must take before the offer is takeable, mirroring planBorrow's prep but from the
 * lending side. An offer whose proposer cannot back it is rejected by verifyOffer ("lender lacks credit" or
 * "lender allowance too low"), so publishing without these produces a dead offer:
 *   - USDC is an HTS token: the account must associate before it can hold any.
 *   - WHBAR is not HBAR: a lender holding HBAR must wrap it, exactly as the borrower path does for collateral.
 *   - PWN must be approved for the credit, or createLOAN cannot pull it.
 * Returns the steps plus the honest shortfall, so the page can refuse to publish instead of publishing a dud.
 */
export function planLend({
	terms: t,
	account,
	usdc,
	whbar
}: {
	terms: LendTerms;
	account: Account;
	usdc: { associated: boolean; balance: bigint };
	whbar: bigint;
}): LendPrep | { error: string } {
	const credit = tokenOf(t.credit);
	if (credit.symbol === 'USDC' && !usdc.associated)
		return { error: 'Associate USDC with your Hedera account first: USDC is an HTS token and the account cannot hold it unassociated.' };

	const need = units(t.limit, credit.decimals);
	let have = credit.symbol === 'USDC' ? usdc.balance : whbar;
	const steps: Step[] = [];

	if (credit.symbol === 'WHBAR' && whbar < need) {
		const wrap = need - whbar;
		if (account.tinybars < wrap + HBAR_FEE_RESERVE)
			return {
				error:
					`You need ${Number(wrap) / 1e8} HBAR to wrap plus ~5 HBAR for fees, and have ` +
					`${Number(account.tinybars) / 1e8}. Lower the total limit or add HBAR.`
			};
		steps.push({
			kind: 'call',
			label: `Wrap ${Number(wrap) / 1e8} HBAR into WHBAR`,
			contract: WHBAR,
			data: encodeFunctionData({ abi: tokenAbi, functionName: 'deposit' }),
			value: wrap,
			gas: GAS.deposit
		});
		// The wrap is part of the plan, so after it runs the wallet holds the full limit.
		have = need;
	}

	if (have < need)
		return {
			error:
				`You can back ${Number(have) / 10 ** credit.decimals} ${shownToken(t.credit)} but the offer promises ` +
				`${t.limit}. Lower the total limit or add ${shownToken(t.credit)}.`
		};

	// Approve the whole limit: the contract pulls credit per loan, up to the shared ceiling.
	steps.push({
		kind: 'approve',
		label: `Allow the PWN loan contract to take ${t.limit} ${shownToken(t.credit)} when a borrower accepts`,
		token: credit,
		hts: credit.hts,
		spender: LOAN,
		amount: need,
		gas: credit.hts ? GAS.approveHts : GAS.approveErc20
	});

	return { steps, need, have, associated: credit.symbol === 'USDC' ? usdc.associated : true };
}

/**
 * The on-chain alternative to signing: makeProposal(proposal) marks the hash as made, so createLOAN skips the
 * signature check entirely. Works for any account type, including ED25519, because it is an ordinary contract call.
 * Verified by eth_call against the deployed contract: succeeds from the stated proposer, reverts
 * CallerIsNotStatedProposer from any other address.
 */
export const makeProposalStep = (proposal: Record<string, unknown>): Step => ({
	kind: 'call',
	label: 'Record your offer on-chain (makeProposal), so no ECDSA signature is needed',
	// Both fields matter: the EVM route sends to `address`, while toNativeTx does ContractId.fromString(`id`) and
	// throws on an empty string. The elastic proposal's EVM address is not a long-zero form (checked against the
	// mirror node), so its id comes from the deployment file rather than being derived.
	contract: { address: ELASTIC, id: ELASTIC_ID },
	data: encodeFunctionData({ abi: ELASTIC_ABI, functionName: 'makeProposal', args: [proposal as never] }),
	gas: 1_200_000
});

/** True when the offer is already recorded on-chain, so no signature is needed. */
export async function isMadeOnChain(proposalHash: Hex): Promise<boolean> {
	return (await publicClient.readContract({
		address: ELASTIC,
		abi: ELASTIC_ABI,
		functionName: 'proposalsMade',
		args: [proposalHash]
	})) as boolean;
}

/** Everything planLend needs, read once: the account (for HBAR), its USDC state, and its WHBAR balance. */
export async function lendState(evm: Hex, account: Account | null) {
	const [usdc, whbar] = await Promise.all([
		account ? usdcState(account.id) : Promise.resolve({ associated: false, balance: 0n }),
		publicClient.readContract({ address: WHBAR.address, abi: tokenAbi, functionName: 'balanceOf', args: [evm] })
	]);
	return { account, usdc, whbar: whbar as bigint };
}

export type LenderBalance = { balance: bigint; allowance: bigint };

/** What the lender must already have for the offer to be takeable: credit tokens, and an allowance to PWN. */
export async function lenderReadiness(lender: Hex, t: LendTerms): Promise<LenderBalance> {
	const credit = tokenOf(t.credit);
	// An HTS token's balanceOf/allowance REVERT for an account with no token relation instead of returning 0
	// (verified on testnet USDC). Reading them as 0 is what the caller wants: no relation means no credit.
	const [balance, allowance] = await Promise.all([
		publicClient
			.readContract({ address: credit.address, abi: creditAbi, functionName: 'balanceOf', args: [lender] })
			.catch(() => 0n),
		publicClient
			.readContract({
				address: credit.address,
				abi: creditAbi,
				functionName: 'allowance',
				args: [lender, LOAN.address]
			})
			.catch(() => 0n)
	]);
	return { balance: balance as bigint, allowance: allowance as bigint };
}
