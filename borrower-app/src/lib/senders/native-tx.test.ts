import { describe, expect, it } from 'vitest';
import {
	AccountAllowanceApproveTransaction,
	AccountId,
	ContractExecuteTransaction,
	Hbar,
	TokenAssociateTransaction,
	TokenId,
	Transaction,
	TransactionId
} from '@hiero-ledger/sdk';
import fixture from '../fixtures/golden-loans.json' with { type: 'json' };
import { ELASTIC, LOAN, USDC, WHBAR } from '../config.js';
import { encodeCreateLoan, type LiveOffer } from '../pwn.js';
import { toNativeTx } from './native-tx.js';
import { makeProposalStep } from '../lend.js';
import type { Hex, Step } from '../steps.js';

const ACCOUNT = '0.0.1001';

const offer24: LiveOffer = {
	offer: 24,
	credit: 'USDC',
	collateral: 'WHBAR',
	max: '19000000',
	signature: fixture.loans[0].signature as Hex,
	proposal: fixture.loans[0].proposal as unknown as LiveOffer['proposal']
};

// Freeze against a fixed node, then round-trip through bytes: the wallet receives exactly this.
function frozen(step: Step) {
	const tx = toNativeTx(step, ACCOUNT);
	tx.setTransactionId(TransactionId.generate(ACCOUNT));
	tx.setNodeAccountIds([AccountId.fromString('0.0.3')]);
	tx.freeze();
	return Transaction.fromBytes(tx.toBytes());
}

const bytes = (hex: string): number[] =>
	(hex.replace(/^0x/, '').match(/.{2}/g) ?? []).map((b) => parseInt(b, 16));

describe('toNativeTx', () => {
	it('createLOAN becomes a contract call to the loan contract', () => {
		const input = encodeCreateLoan(offer24, 500_000n);
		const tx = frozen({
			kind: 'call',
			label: 'Open the loan (createLOAN)',
			contract: LOAN,
			data: input,
			gas: 700000
		}) as ContractExecuteTransaction;
		expect(tx).toBeInstanceOf(ContractExecuteTransaction);
		expect(tx.contractId?.toString()).toBe('0.0.11717026');
		expect(tx.gas?.toNumber()).toBe(700000);
		expect([...(tx.functionParameters ?? [])]).toEqual(bytes(input));
	});

	// The ED25519 lend path sends makeProposal through this same converter. An empty `id` here would throw
	// ContractId.fromString(''), so this pins the id the elastic proposal step resolves to.
	it('makeProposal is a contract call to the elastic proposal, with a resolvable 0.0.x id', () => {
		// A structurally complete proposal: encoding is what the test checks, not the values.
		const proposal = {
			collateralCategory: 0, collateralAddress: WHBAR.address, collateralId: 0n,
			checkCollateralStateFingerprint: false, collateralStateFingerprint: `0x${'0'.repeat(64)}`,
			creditAddress: USDC.address, creditPerCollateralUnit: 1n, minCreditAmount: 1n,
			availableCreditLimit: 1n, utilizedCreditId: `0x${'0'.repeat(64)}`, fixedInterestAmount: 0n,
			accruingInterestAPR: 1000, durationOrDate: 259200, expiration: 1800000000n,
			allowedAcceptor: `0x${'0'.repeat(40)}`, proposer: `0x${'1'.repeat(40)}`,
			proposerSpecHash: `0x${'0'.repeat(64)}`, isOffer: true, refinancingLoanId: 0n,
			nonceSpace: 0n, nonce: 1n, loanContract: LOAN.address
		};
		const step = makeProposalStep(proposal) as Extract<Step, { kind: 'call' }>;
		const tx = frozen(step) as ContractExecuteTransaction;
		expect(tx).toBeInstanceOf(ContractExecuteTransaction);
		// 0x97036b12… -> 0.0.11717030, the contract_id the mirror node reports for that address.
		expect(tx.contractId?.toString()).toBe('0.0.11717030');
		expect(tx.gas?.toNumber()).toBe(step.gas);
	});

	it('wrap is a payable call to WHBAR.deposit()', () => {
		const tx = frozen({
			kind: 'call',
			label: 'Wrap 10 HBAR into WHBAR',
			contract: WHBAR,
			data: '0xd0e30db0',
			value: 1_000_000_000n,
			gas: 100000
		}) as ContractExecuteTransaction;
		expect(tx).toBeInstanceOf(ContractExecuteTransaction);
		expect(tx.contractId?.toString()).toBe('0.0.5816542');
		expect(tx.payableAmount!.toTinybars().toString()).toBe('1000000000');
		expect([...(tx.functionParameters ?? [])]).toEqual(bytes('0xd0e30db0'));
	});

	it('associate becomes a token associate for the account', () => {
		const tx = frozen({ kind: 'associate', label: 'associate', token: USDC }) as TokenAssociateTransaction;
		expect(tx).toBeInstanceOf(TokenAssociateTransaction);
		expect(tx.accountId?.toString()).toBe(ACCOUNT);
		expect(tx.tokenIds?.map((t: TokenId) => t.toString())).toEqual(['0.0.429274']);
	});

	it('a USDC approve becomes an HTS token allowance', () => {
		const tx = frozen({
			kind: 'approve',
			label: 'approve',
			token: USDC,
			hts: true,
			spender: LOAN,
			amount: 1_500_000n,
			gas: 1_000_000
		}) as AccountAllowanceApproveTransaction;
		expect(tx).toBeInstanceOf(AccountAllowanceApproveTransaction);
		const allowances = tx.tokenApprovals;
		expect(allowances.length).toBe(1);
		expect(allowances[0].tokenId?.toString()).toBe('0.0.429274');
		expect(allowances[0].ownerAccountId?.toString()).toBe(ACCOUNT);
		expect(allowances[0].spenderAccountId?.toString()).toBe('0.0.11717026');
		expect(allowances[0].amount?.toString()).toBe('1500000');
	});

	it('a WHBAR approve becomes an ERC-20 approve call on the WHBAR contract', () => {
		const tx = frozen({
			kind: 'approve',
			label: 'approve',
			token: WHBAR,
			hts: false,
			spender: LOAN,
			amount: 1_500_000_000n,
			gas: 100000
		}) as ContractExecuteTransaction;
		expect(tx).toBeInstanceOf(ContractExecuteTransaction);
		expect(tx.contractId?.toString()).toBe('0.0.5816542');
		// approve(0x8cE5…5e93, 1500000000)
		const expected = [
			0x09, 0x5e, 0xa7, 0xb3, // selector
			...Array(12).fill(0),
			...bytes('8cE5D228736cCcFF0b96C8F621d76cC0D43C5e93'),
			...bytes('0000000000000000000000000000000000000000000000000000000059682f00')
		];
		expect([...(tx.functionParameters ?? [])]).toEqual(expected);
		expect(tx.maxTransactionFee!.toTinybars().toString()).toBe(
			new Hbar(10).toTinybars().toString()
		);
	});
});
