import {
	encodeAbiParameters,
	encodeFunctionData,
	formatUnits,
	getAbiItem,
	parseUnits,
	type AbiFunction,
	type AbiParameter
} from 'viem';
import { ELASTIC, HBAR_FEE_RESERVE, LOAN, OFFERS_URL, USDC, WHBAR, ZERO, elasticAbi, loanAbi, tokenAbi, GAS } from './config.js';
import { accruedInterest, collateralFor } from '../../../scripts/lib/loan-math.mjs';
import type { Account, Hex, Step } from './steps.js';

export type Token = typeof USDC | typeof WHBAR;

// The fields the app reads: the terms it shows, plus what verifying a signed offer needs (offers.ts).
export type Proposal = {
	proposer: Hex;
	allowedAcceptor: Hex;
	minCreditAmount: string | number;
	creditPerCollateralUnit: string | number;
	accruingInterestAPR: number;
	durationOrDate: number;
	expiration: number;
	creditAddress: Hex;
	collateralAddress: Hex;
	collateralCategory: number;
	collateralId: string | number;
	checkCollateralStateFingerprint: boolean;
	collateralStateFingerprint: Hex;
	availableCreditLimit: string | number;
	utilizedCreditId: Hex;
	fixedInterestAmount: string | number;
	proposerSpecHash: Hex;
	isOffer: boolean;
	refinancingLoanId: string | number;
	nonceSpace: string | number;
	nonce: string | number;
	loanContract: Hex;
};
export type LiveOffer = {
	offer: number;
	credit: 'USDC' | 'WHBAR';
	collateral: 'USDC' | 'WHBAR';
	max: string;
	signature: Hex;
	proposal: Proposal;
};
export type OffersData = {
	network: string;
	protocol: string;
	offersTopic: string;
	hbarUsd: { price: number; source: string; at: string };
	offers: LiveOffer[];
};

// Where the offers come from. Hosted by the gateway: its verified list. Built as a local file: the HCS topic
// itself, verified in the browser (offers.ts). VITE_OFFERS picks; the app works either way. The import is lazy
// because offers.ts imports this module for the token and proposal types.
export const fetchOffers = async (): Promise<OffersData> => {
	if (import.meta.env.VITE_OFFERS === 'hcs') {
		const { offersFromTopic } = await import('./offers.js');
		return offersFromTopic();
	}
	const r = await fetch(OFFERS_URL);
	const body = await r.json();
	if (!r.ok) throw new Error(body.error ?? `offers unavailable (${r.status})`);
	return body;
};

export const tokenOf = (s: 'USDC' | 'WHBAR'): Token => (s === 'USDC' ? USDC : WHBAR);
export const tokenByAddress = (a: string): Token | null =>
	[USDC, WHBAR].find((t) => t.address.toLowerCase() === a.toLowerCase()) ?? null;
export const shown = (t: Token): string => (t.symbol === 'WHBAR' ? 'HBAR' : 'USDC');
export const fmt = (v: bigint, t: Token): string => formatUnits(v, t.decimals);

// Offers anyone can take, plus those reserved for this address; cheapest APR first.
export function visibleOffers(offers: LiveOffer[], evm: Hex | null): LiveOffer[] {
	return offers
		.filter(
			(o) =>
				o.proposal.allowedAcceptor === ZERO ||
				(evm !== null && o.proposal.allowedAcceptor.toLowerCase() === evm.toLowerCase())
		)
		.sort((a, b) => a.proposal.accruingInterestAPR - b.proposal.accruingInterestAPR);
}

// Decimal string to base units, or null. Rejects empty input, exponents, and too many decimals.
export function parseAmount(input: string, decimals: number): bigint | null {
	if (!/^\d+(\.\d+)?$/.test(input)) return null;
	if ((input.split('.')[1]?.length ?? 0) > decimals) return null;
	return parseUnits(input, decimals);
}

export type Terms = {
	collateral: bigint;
	interest: bigint;
	repay: bigint;
	aprPercent: number;
	termDays: number;
	dueBy: Date;
	usd: { borrowed: number; collateral: number };
	ltvPercent: number;
};

export function terms(o: LiveOffer, amount: bigint, hbarUsd: number, nowSec: number): Terms {
	const credit = tokenOf(o.credit);
	const coll = tokenOf(o.collateral);
	const cpcu = BigInt(o.proposal.creditPerCollateralUnit);
	const collateral = collateralFor(amount, cpcu);
	const interest = accruedInterest(amount, o.proposal.accruingInterestAPR, o.proposal.durationOrDate);
	const creditUsd = Number(formatUnits(amount, credit.decimals)) * (credit.symbol === 'USDC' ? 1 : hbarUsd);
	const collUsd = Number(formatUnits(collateral, coll.decimals)) * (coll.symbol === 'USDC' ? 1 : hbarUsd);
	return {
		collateral,
		interest,
		repay: amount + interest,
		aprPercent: o.proposal.accruingInterestAPR / 100,
		termDays: o.proposal.durationOrDate / 86400,
		dueBy: new Date((nowSec + o.proposal.durationOrDate) * 1000),
		usd: { borrowed: creditUsd, collateral: collUsd },
		ltvPercent: (creditUsd / collUsd) * 100
	};
}

const proposalParams = (getAbiItem({ abi: elasticAbi, name: 'encodeProposalData' }) as AbiFunction).inputs;

// The HCS JSON mixes JSON numbers and decimal strings for integers; viem needs bigint.
function toAbi(p: AbiParameter, v: unknown): unknown {
	if (/^u?int/.test(p.type)) return BigInt(v as string | number);
	if (p.type === 'tuple')
		return Object.fromEntries(
			(p as { components: readonly AbiParameter[] }).components.map((c) => [
				c.name,
				toAbi(c, (v as Record<string, unknown>)[c.name!])
			])
		);
	if (p.type === 'address') return (v as string).toLowerCase();
	return v;
}

// The exact createLOAN calldata borrower-kit builds; pinned to two real loans in pwn.test.ts.
export function encodeCreateLoan(o: LiveOffer, creditAmount: bigint): Hex {
	const proposalData = encodeAbiParameters(proposalParams, [
		toAbi(proposalParams[0], o.proposal),
		{ creditAmount }
	] as never);
	return encodeFunctionData({
		abi: loanAbi,
		functionName: 'createLOAN',
		args: [
			{
				proposalContract: ELASTIC,
				proposalData,
				proposalInclusionProof: [],
				signature: o.signature
			},
			{ sourceOfFunds: o.proposal.proposer },
			{ refinancingLoanId: 0n, revokeNonce: false, nonce: 0n },
			'0x'
		]
	});
}

export type TokenState = { associated: boolean; balance: bigint };

// Ports borrower-kit/borrow.mjs `borrow`: association, collateral (wrap or USDC balance), approve, createLOAN, unwrap.
export function planBorrow({
	offer,
	amount,
	account,
	usdc,
	whbar,
	keepWhbar
}: {
	offer: LiveOffer;
	amount: bigint;
	account: Account;
	usdc: TokenState;
	whbar: bigint;
	keepWhbar: boolean;
}): { steps: Step[] } | { error: string } {
	const credit = tokenOf(offer.credit);
	const coll = tokenOf(offer.collateral);
	const min = BigInt(offer.proposal.minCreditAmount);
	const max = BigInt(offer.max);
	if (amount < min || amount > max)
		return { error: `amount must be ${fmt(min, credit)}–${fmt(max, credit)} ${shown(credit)}` };

	const collateral = collateralFor(amount, BigInt(offer.proposal.creditPerCollateralUnit));
	const steps: Step[] = [];
	// USDC is either received (credit) or paid (collateral), so the account needs to hold it either way.
	if (!usdc.associated)
		steps.push({
			kind: 'associate',
			label: 'Let your account hold USDC (one-time token association)',
			token: USDC
		});

	if (coll === WHBAR) {
		const wrap = collateral > whbar ? collateral - whbar : 0n;
		if (wrap > 0n) {
			if (account.tinybars < wrap + HBAR_FEE_RESERVE)
				return {
					error: `need ${formatUnits(wrap, 8)} HBAR to wrap plus ~5 HBAR for fees; have ${formatUnits(account.tinybars, 8)}`
				};
			steps.push({
				kind: 'call',
				label: `Wrap ${formatUnits(wrap, 8)} HBAR into WHBAR`,
				contract: WHBAR,
				data: encodeFunctionData({ abi: tokenAbi, functionName: 'deposit' }),
				value: wrap,
				gas: GAS.deposit
			});
		}
	} else if (usdc.balance < collateral)
		return {
			error: `need ${formatUnits(collateral, 6)} USDC as collateral; get testnet USDC at faucet.circle.com (Hedera testnet, account ${account.id})`
		};

	steps.push({
		kind: 'approve',
		label: `Allow the PWN loan contract to take ${fmt(collateral, coll)} ${shown(coll)} as collateral`,
		token: coll,
		hts: coll.hts,
		spender: LOAN,
		amount: collateral,
		gas: coll.hts ? GAS.approveHts : GAS.approveErc20
	});
	steps.push({
		kind: 'call',
		label: 'Open the loan (createLOAN)',
		contract: LOAN,
		data: encodeCreateLoan(offer, amount),
		gas: GAS.create
	});
	if (credit === WHBAR && !keepWhbar)
		steps.push({
			kind: 'call',
			label: `Unwrap ${fmt(amount, WHBAR)} WHBAR to HBAR`,
			contract: WHBAR,
			data: encodeFunctionData({ abi: tokenAbi, functionName: 'withdraw', args: [amount] }),
			gas: GAS.withdraw
		});
	return { steps };
}

// Ports borrower-kit/borrow.mjs `repay`: top up WHBAR if needed, approve principal + interest + margin, repayLOAN.
export function planRepay({
	loan,
	due,
	account,
	evm,
	usdc,
	whbar,
	keepWhbar
}: {
	loan: {
		id: bigint;
		status: number;
		borrower: Hex;
		credit: { assetAddress: Hex; amount: bigint };
		collateral: { assetAddress: Hex; amount: bigint };
	};
	due: bigint;
	account: Account;
	evm: Hex;
	usdc: TokenState;
	whbar: bigint;
	keepWhbar: boolean;
}): { steps: Step[] } | { error: string } {
	if (loan.status !== 2) return { error: `loan is not running (status ${loan.status})` };
	if (loan.borrower.toLowerCase() !== evm.toLowerCase())
		return { error: `only the borrower ${loan.borrower} can repay from this page` };
	const credit = tokenByAddress(loan.credit.assetAddress);
	const coll = tokenByAddress(loan.collateral.assetAddress);
	if (!credit || !coll) return { error: 'not a USDC/WHBAR loan' };

	// Interest accrues per minute, so approve a little extra to survive a block or two of delay.
	const margin = due + due / 1000n + 1n;
	let balance = credit === WHBAR ? whbar : usdc.balance;
	const steps: Step[] = [];

	if (credit === WHBAR && balance < margin) {
		const wrap = margin - balance;
		if (account.tinybars < wrap + HBAR_FEE_RESERVE)
			return {
				error: `need ${formatUnits(wrap, 8)} HBAR to wrap plus ~5 HBAR for fees; have ${formatUnits(account.tinybars, 8)}`
			};
		steps.push({
			kind: 'call',
			label: `Wrap ${formatUnits(wrap, 8)} HBAR into WHBAR`,
			contract: WHBAR,
			data: encodeFunctionData({ abi: tokenAbi, functionName: 'deposit' }),
			value: wrap,
			gas: GAS.deposit
		});
		balance = margin;
	}
	if (balance < due)
		return {
			error: `need ${fmt(due, credit)} ${shown(credit)} to repay (principal + interest), have ${fmt(balance, credit)}`
		};

	const approve = balance < margin ? balance : margin;
	steps.push({
		kind: 'approve',
		label: `Allow the PWN loan contract to take up to ${fmt(approve, credit)} ${shown(credit)} for repayment`,
		token: credit,
		hts: credit.hts,
		spender: LOAN,
		amount: approve,
		gas: credit.hts ? GAS.approveHts : GAS.approveErc20
	});
	steps.push({
		kind: 'call',
		label: `Repay loan #${loan.id} (repayLOAN)`,
		contract: LOAN,
		data: encodeFunctionData({ abi: loanAbi, functionName: 'repayLOAN', args: [loan.id] }),
		gas: GAS.repay
	});
	if (coll === WHBAR && !keepWhbar)
		steps.push({
			kind: 'call',
			label: `Unwrap ${fmt(loan.collateral.amount, WHBAR)} WHBAR collateral to HBAR`,
			contract: WHBAR,
			data: encodeFunctionData({
				abi: tokenAbi,
				functionName: 'withdraw',
				args: [loan.collateral.amount]
			}),
			gas: GAS.withdraw
		});
	return { steps };
}
