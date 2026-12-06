import { describe, expect, it } from 'vitest';
import { parseUnits } from 'viem';
import { buildElasticOffer, planLend, signOffer, termsOf, termsProblem, MIN_TERM_SEC } from './lend.js';
import { USDC, WHBAR } from './config.js';
import type { Account, Hex } from './steps.js';

// These pin the arithmetic a lender's offer depends on. The EIP-712 envelope and the signature are pinned to the
// deployed contract in scripts/test/proposal-712.test.mjs, which needs a chain read; here the shapes are checked.
const proposer = '0x609714639991f70c5264a5f91f7fc5a39788ca93' as Hex;
const terms = {
	credit: 'USDC' as const,
	collateral: 'WHBAR' as const,
	collateralPerCredit: '25',
	minCredit: '1',
	limit: '20',
	aprPercent: '10',
	durationSec: 3 * 86_400,
	validSec: 86_400
};
const NOW = 1_800_000_000;

describe('elastic offer terms', () => {
	it('converts whole tokens to base units at each token`s own decimals', () => {
		// USDC 6 decimals, WHBAR 8 decimals: 25 WHBAR per USDC must become an integer in WHBAR's units.
		const perCredit = parseUnits('25', WHBAR.decimals);
		const cpcu = (10n ** BigInt(USDC.decimals) * 10n ** 38n) / perCredit;
		expect(cpcu).toBe(10n ** 6n * 10n ** 38n / 25n / 10n ** 8n);
		expect(parseUnits('1', USDC.decimals)).toBe(1_000_000n);
		expect(parseUnits('20', USDC.decimals)).toBe(20_000_000n);
	});

	it('states terms in the offer-format shape', () => {
		const t = termsOf({ expiration: NOW + 86_400 }, terms);
		expect(t.credit).toEqual({ symbol: 'USDC', min: '1', limit: '20' });
		expect(t.collateral).toEqual({ symbol: 'WHBAR', perCredit: '25' });
		expect(t.aprPercent).toBe('10');
		expect(t.durationSec).toBe(259_200);
		expect(t.expiresAt).toBe(NOW + 86_400);
	});

	it('rejects an offer with a zero collateral ratio instead of producing a broken one', async () => {
		await expect(buildElasticOffer(proposer, { ...terms, collateralPerCredit: '0' }, NOW)).rejects.toThrow(
			/Collateral per credit must be at least/
		);
	});

	it('rejects more decimals than the token has', async () => {
		await expect(buildElasticOffer(proposer, { ...terms, minCredit: '1.0000001' }, NOW)).rejects.toThrow(/at most 6 decimals for USDC/);
	});
});

// The prep steps are what stops a lender publishing an offer nobody can take: verifyOffer rejects it with
// "lender lacks credit" or "lender allowance too low", and the borrower sees a dead offer.
const account = (tinybars: bigint): Account => ({
	id: '0.0.1234',
	evm: proposer,
	tinybars
});

describe('lender prep steps', () => {
	it('wraps HBAR into WHBAR when lending WHBAR without enough WHBAR', () => {
		// 20 HBAR limit, holding none: the page must wrap, exactly as the borrower path does for collateral.
		const plan = planLend({
			terms: { ...terms, credit: 'WHBAR' },
			account: account(100n * 10n ** 8n),
			usdc: { associated: true, balance: 0n },
			whbar: 0n
		});
		expect('error' in plan).toBe(false);
		if ('error' in plan) return;
		expect(plan.steps[0]?.kind).toBe('call');
		expect(plan.steps[0]?.label).toMatch(/Wrap 20 HBAR/);
		expect(plan.steps.at(-1)?.kind).toBe('approve');
	});

	it('refuses to wrap when the wrap plus fees exceeds the HBAR balance', () => {
		const plan = planLend({
			terms: { ...terms, credit: 'WHBAR' },
			account: account(6n * 10n ** 8n), // 6 HBAR: 20 to wrap + 5 reserve does not fit
			usdc: { associated: true, balance: 0n },
			whbar: 0n
		});
		expect('error' in plan && plan.error).toMatch(/Lower the total limit/);
	});

	it('skips the wrap when the WHBAR balance already covers the limit', () => {
		const plan = planLend({
			terms: { ...terms, credit: 'WHBAR' },
			account: account(0n),
			usdc: { associated: true, balance: 0n },
			whbar: parseUnits('25', WHBAR.decimals)
		});
		expect('error' in plan).toBe(false);
		if ('error' in plan) return;
		expect(plan.steps.map((s) => s.kind)).toEqual(['approve']);
	});

	it('refuses an unassociated account for USDC credit instead of promising a takeable offer', () => {
		const plan = planLend({
			terms,
			account: account(10n ** 10n),
			usdc: { associated: false, balance: 0n },
			whbar: 0n
		});
		expect('error' in plan && plan.error).toMatch(/Associate USDC/);
	});

	it('refuses when the USDC balance cannot back the limit', () => {
		const plan = planLend({
			terms,
			account: account(10n ** 10n),
			usdc: { associated: true, balance: parseUnits('5', 6) }, // 5 of the 20 promised
			whbar: 0n
		});
		expect('error' in plan && plan.error).toMatch(/can back 5 USDC but the offer promises 20/);
	});

	it('increases the existing allowance by the new offer limit', () => {
		const plan = planLend({
			terms,
			account: account(10n ** 10n),
			usdc: { associated: true, balance: parseUnits('20', 6) },
			whbar: 0n,
			allowance: parseUnits('15', 6)
		});
		expect('error' in plan).toBe(false);
		if ('error' in plan) return;
		const approve = plan.steps[0];
		expect(approve.kind).toBe('approve');
		if (approve.kind !== 'approve') return;
		expect(approve.amount).toBe(parseUnits('35', 6));
		expect(approve.hts).toBe(true); // USDC is an HTS token: the allowance is a token allowance
	});
});

// Every number the offer is built from, including the ones that used to slip through: a cleared "valid hours" gave
// expiration === now (an offer born expired) and a non-numeric APR gave NaN, failing only at the wallet prompt.
describe('term validation', () => {
	it('accepts the defaults', () => {
		expect(termsProblem(terms)).toBeNull();
	});

	it('rejects a cleared offer-validity, which would expire the offer on arrival', () => {
		expect(termsProblem({ ...terms, validSec: 0 })).toMatch(/stay valid/);
		expect(termsProblem({ ...terms, validSec: Number('') })).toMatch(/stay valid/);
		expect(termsProblem({ ...terms, validSec: undefined as never })).toMatch(/stay valid/);
	});

	it('rejects a non-numeric APR instead of hashing NaN into the signature', () => {
		expect(termsProblem({ ...terms, aprPercent: 'abc' })).toMatch(/APR % must be a number/);
		expect(termsProblem({ ...terms, aprPercent: '' })).toMatch(/APR % must be a number/);
	});

	it('rejects a non-numeric or zero collateral ratio', () => {
		expect(termsProblem({ ...terms, collateralPerCredit: 'x' })).toMatch(/Collateral per credit must be a number/);
		expect(termsProblem({ ...terms, collateralPerCredit: '0' })).toMatch(/Collateral per credit must be at least/);
	});

	it('rejects a term below the contract minimum', () => {
		expect(termsProblem({ ...terms, durationSec: MIN_TERM_SEC - 1 })).toMatch(/at least 10 minutes/);
		expect(termsProblem({ ...terms, durationSec: MIN_TERM_SEC })).toBeNull();
	});

	it('rejects an APR above the contract maximum', () => {
		expect(termsProblem({ ...terms, aprPercent: '160001' })).toMatch(/at most 160000/);
	});

	it('rejects a limit below the smallest loan', () => {
		expect(termsProblem({ ...terms, minCredit: '30', limit: '20' })).toMatch(/cannot be less than the smallest loan/);
	});

	it('buildElasticOffer refuses invalid terms instead of producing an unsigned-off-able proposal', async () => {
		await expect(buildElasticOffer(proposer, { ...terms, aprPercent: 'abc' }, NOW)).rejects.toThrow(/APR/);
	});
});

// The lend page decides whether to offer the form by checking for sender.signTypedData. A sender that cannot sign
// must therefore OMIT the method, not define one that throws: a throwing method is truthy, so the check passes and
// the ED25519 user only discovers the problem after filling the whole form.
describe('sender capability signalling', () => {
	it('signOffer refuses a sender with no signTypedData', async () => {
		const proposal = { proposer };
		await expect(
			signOffer({
				signer: { evm: proposer }, // an ED25519 WalletConnect signer, which has no ECDSA path
				proposal: proposal as never,
				terms: {},
				rationale: 'x'
			})
		).rejects.toThrow(/cannot sign EIP-712/);
	});
});
