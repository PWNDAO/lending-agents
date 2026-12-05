import { describe, expect, it } from 'vitest';
import fixture from './fixtures/golden-loans.json' with { type: 'json' };
import { collateralFor } from '../../../scripts/lib/loan-math.mjs';
import { encodeCreateLoan, planBorrow, planRepay, type LiveOffer } from './pwn.js';
import { USDC, WHBAR } from './config.js';
import type { Hex } from './steps.js';

const offerOf = (n: number) => {
	const loan = fixture.loans.find((l) => l.offer === n)!;
	return {
		offer: loan.offer,
		credit: 'USDC',
		collateral: 'WHBAR',
		max: '0',
		signature: loan.signature as Hex,
		proposal: loan.proposal as unknown as LiveOffer['proposal']
	} satisfies LiveOffer;
};

describe('createLOAN encoding', () => {
	for (const loan of fixture.loans) {
		it(`reproduces the on-chain input of loan #${loan.loanId}`, () => {
			const input = encodeCreateLoan(offerOf(loan.offer), BigInt(loan.creditAmount));
			expect(input).toBe(loan.input);
			expect(
				collateralFor(BigInt(loan.creditAmount), BigInt(loan.proposal.creditPerCollateralUnit))
			).toBe(BigInt(loan.collateralAmount));
		});
	}
});

const offer24: LiveOffer = { ...offerOf(24), max: '19000000' };
const account = {
	id: '0.0.1001',
	evm: '0x1111111111111111111111111111111111111111' as Hex,
	tinybars: 10_000_000_000n
};

describe('planBorrow', () => {
	it('associates, wraps, approves and opens the loan', () => {
		const plan = planBorrow({
			offer: offer24,
			amount: 500_000n,
			account,
			usdc: { associated: false, balance: 0n },
			whbar: 500_000_000n,
			keepWhbar: false
		});
		if ('error' in plan) throw new Error(plan.error);
		expect(plan.steps.map((s) => s.kind)).toEqual(['associate', 'call', 'approve', 'call']);
		const wrap = plan.steps[1];
		expect(wrap.kind === 'call' && wrap.value).toBe(1_000_000_000n);
		const approve = plan.steps[2];
		expect(approve.kind === 'approve' && approve.amount).toBe(1_500_000_000n);
		expect(approve.kind === 'approve' && approve.gas).toBe(100000);
		const create = plan.steps[3];
		expect(create.kind === 'call' && create.data).toBe(fixture.loans[0].input);
		expect(create.kind === 'call' && create.gas).toBe(700000);
	});

	it('refuses when there is not enough HBAR to wrap', () => {
		expect(
			planBorrow({
				offer: offer24,
				amount: 500_000n,
				account: { ...account, tinybars: 1_000_000_000n },
				usdc: { associated: false, balance: 0n },
				whbar: 500_000_000n,
				keepWhbar: false
			})
		).toEqual({ error: 'need 10 HBAR to wrap plus ~5 HBAR for fees; have 10' });
	});
});

describe('planRepay', () => {
	it('approves principal + interest with margin, repays and unwraps the collateral', () => {
		const plan = planRepay({
			loan: {
				id: 8n,
				status: 2,
				borrower: '0x1111111111111111111111111111111111111111',
				credit: { assetAddress: USDC.address, amount: 500_000n },
				collateral: { assetAddress: WHBAR.address, amount: 1_500_000_000n }
			},
			due: 500_247n,
			account,
			evm: account.evm,
			usdc: { associated: true, balance: 1_000_000n },
			whbar: 0n,
			keepWhbar: false
		});
		if ('error' in plan) throw new Error(plan.error);
		expect(plan.steps.map((s) => s.kind)).toEqual(['approve', 'call', 'call']);
		const approve = plan.steps[0];
		expect(approve.kind === 'approve' && approve.amount).toBe(500_748n);
		expect(approve.kind === 'approve' && approve.gas).toBe(1000000);
		const repay = plan.steps[1];
		expect(repay.kind === 'call' && repay.gas).toBe(1200000);
		const unwrap = plan.steps[2];
		expect(unwrap.kind === 'call' && unwrap.data.startsWith('0x2e1a7d4d')).toBe(true);
	});
});
