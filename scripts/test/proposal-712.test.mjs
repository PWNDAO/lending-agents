import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { PROPOSAL_TYPES, proposalTypedData } from "../lib/proposal-712.mjs";
import { elasticProposals, buildElasticOffer, loan, D } from "../lib/pwn.mjs";

// The contract is the authority on the EIP-712 format. A wrong domain name, a wrong version, or a field left as
// uint256 instead of its packed width all produce a hash the contract rejects, and the only symptom in production
// is "invalid signature" when a borrower tries to accept the offer. This test is what keeps the shared module honest.
const proposal = {
	collateralCategory: 0,
	collateralAddress: D.testTokens.WHBAR.address,
	collateralId: 0n,
	checkCollateralStateFingerprint: false,
	collateralStateFingerprint: ethers.ZeroHash,
	creditAddress: D.testTokens.USDC.address,
	creditPerCollateralUnit: 10n ** 6n * 10n ** 38n / 25n, // 25 WHBAR per USDC
	minCreditAmount: 1_000_000n,
	availableCreditLimit: 10_000_000n,
	utilizedCreditId: ethers.keccak256(ethers.toBeHex(7n, 32)),
	fixedInterestAmount: 0n,
	accruingInterestAPR: 1000, // 10.00 %
	durationOrDate: 259_200,
	expiration: 1_800_000_000,
	allowedAcceptor: ethers.ZeroAddress,
	proposer: '0x609714639991f70c5264a5f91f7fc5a39788ca93',
	proposerSpecHash: ethers.ZeroHash,
	isOffer: true,
	refinancingLoanId: 0n,
	nonceSpace: 0n,
	nonce: 12_345n,
	loanContract: D.simpleLoan
};

const hashOf = (p = proposal) =>
	ethers.TypedDataEncoder.hash(
		{ name: 'PWNSimpleLoanElasticProposal', version: '1.1', chainId: 296, verifyingContract: D.elasticProposal },
		{ Proposal: PROPOSAL_TYPES },
		p
	);

test('the typed-data hash matches getProposalHash on the deployed contract', async () => {
	const onchain = await elasticProposals.getProposalHash(proposal);
	assert.equal(hashOf(), onchain, 'EIP-712 format drifted from the contract');
});

test('packed field widths are part of the type, not uint256', () => {
	const byName = Object.fromEntries(PROPOSAL_TYPES.map((f) => [f.name, f.type]));
	assert.equal(byName.accruingInterestAPR, 'uint24');
	assert.equal(byName.durationOrDate, 'uint32');
	assert.equal(byName.expiration, 'uint40');
	assert.equal(byName.collateralId, 'uint256');
});

test('the envelope handed to a wallet hashes to the same value', async () => {
	// proposalTypedData returns JSON-safe values (decimal strings); a wallet re-encodes them to the same uintN.
	const td = proposalTypedData({ chainId: 296, verifyingContract: D.elasticProposal }, proposal);
	assert.equal(td.domain.name, 'PWNSimpleLoanElasticProposal');
	assert.equal(td.domain.version, '1.1');
	assert.equal(td.primaryType, 'Proposal');
	assert.equal(typeof td.message.nonce, 'string', 'bigint must not leak into JSON');
	assert.equal(td.message.accruingInterestAPR, '1000');

	const onchain = await elasticProposals.getProposalHash(proposal);
	assert.equal(ethers.TypedDataEncoder.hash(td.domain, td.types, td.message), onchain);
});

test('a signature over the typed data recovers to the proposer', async () => {
	// This is the whole lender flow in one assertion: a wallet signs this envelope, and the contract's
	// isValidSignatureNow(proposer, proposalHash, signature) must accept it.
	const w = ethers.Wallet.createRandom();
	const p = { ...proposal, proposer: w.address };
	const td = proposalTypedData({ chainId: 296, verifyingContract: D.elasticProposal }, p);
	const sig = await w.signTypedData(td.domain, td.types, td.message);
	const onchain = await elasticProposals.getProposalHash(p);
	assert.equal(ethers.verifyTypedData(td.domain, td.types, td.message, sig), w.address);
	assert.equal(ethers.recoverAddress(onchain, sig), w.address);
});

// The lend page builds the proposal in the browser (borrower-app/src/lib/lend.ts) while scripts/lib/pwn.mjs builds it
// in Node. They compute the same integer fields by different routes (viem toHex vs ethers toBeHex, Number vs
// parseUnits), so if they diverge a UI-published offer would hash differently from what a CLI lender produces.
// Everything except the random nonce and the timestamps must be identical for identical terms.
test("the browser and CLI builders agree on every deterministic field", async () => {
	const ethersWallet = ethers.Wallet.createRandom();
	const now = 1_800_000_000;
	const t = { credit: "USDC", collateral: "WHBAR", collateralPerCredit: "25", minCredit: "1", limit: "20", aprPercent: "10", durationSec: 259_200, validSec: 86_400 };

	const cli = await buildElasticOffer(ethersWallet, t);
	const { buildElasticOffer: uiBuild } = await import("../../borrower-app/src/lib/lend.ts");
	const ui = await uiBuild(ethersWallet.address, t, now);

	const drop = new Set(["nonce", "utilizedCreditId", "expiration"]);
	const pick = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !drop.has(k)).map(([k, v]) => [k, String(v).toLowerCase()]));
	assert.deepEqual(pick(ui), pick(cli), "the two builders disagree; a UI offer would not match a CLI one");

	// Both compute expiration as <observed block time> + validity, and the UI build was pinned to `now`.
	assert.equal(BigInt(ui.expiration) - BigInt(now), BigInt(t.validSec));
});

// The term limits in scripts/lib/lend-terms.mjs are copies of constants the deployed contract owns. They are not
// read from chain at runtime (a form should not need an extra call to draw itself), so this is what flags a redeploy
// that changes them: the copy and the contract must agree.
test("term limits match the deployed PWNSimpleLoan", async () => {
	const { MIN_TERM_SEC, MAX_APR_PERCENT } = await import("../lib/lend-terms.mjs");
	const onchain = await loan.MIN_LOAN_DURATION();
	assert.equal(BigInt(MIN_TERM_SEC), onchain, "MIN_TERM_SEC drifted from MIN_LOAN_DURATION");

	const apr = await loan.MAX_ACCRUING_INTEREST_APR();
	const decimals = await loan.ACCRUING_INTEREST_APR_DECIMALS();
	assert.equal(BigInt(MAX_APR_PERCENT) * decimals, apr, "MAX_APR_PERCENT drifted from MAX_ACCRUING_INTEREST_APR");
});
