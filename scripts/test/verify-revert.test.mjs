import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { elasticProposals, loan, verifyOffer, D } from "../lib/pwn.mjs";
import { proposalTypedData } from "../lib/proposal-712.mjs";

// An HTS token's balanceOf REVERTS for an account with no token relation, rather than returning 0 (verified on
// testnet USDC). Before this was handled, verifyOffer turned that revert into "invalid: execution reverted",
// which is not an answer: it hides whether the offer is fine and the lender is simply unfunded.
test("an offer from an account with no token relation reports 'lender lacks credit', not a revert", { timeout: 60_000 }, async () => {
	const w = ethers.Wallet.createRandom(); // no Hedera account, no USDC association
	const nonce = BigInt(ethers.hexlify(ethers.randomBytes(16)));
	const p = {
		collateralCategory: 0, collateralAddress: D.testTokens.WHBAR.address, collateralId: 0n,
		checkCollateralStateFingerprint: false, collateralStateFingerprint: ethers.ZeroHash,
		creditAddress: D.testTokens.USDC.address,
		creditPerCollateralUnit: (10n ** 6n * 10n ** 38n) / (25n * 10n ** 8n),
		minCreditAmount: 1_000_000n, availableCreditLimit: 20_000_000n,
		utilizedCreditId: ethers.keccak256(ethers.toBeHex(nonce, 32)),
		fixedInterestAmount: 0n, accruingInterestAPR: 1000, durationOrDate: 259_200,
		expiration: BigInt(Math.floor(Date.now() / 1000) + 86_400),
		allowedAcceptor: ethers.ZeroAddress, proposer: w.address,
		proposerSpecHash: await loan.getLenderSpecHash({ sourceOfFunds: w.address }),
		isOffer: true, refinancingLoanId: 0n, nonceSpace: 0n, nonce, loanContract: D.simpleLoan
	};
	const td = proposalTypedData({ chainId: 296, verifyingContract: D.elasticProposal }, p);
	const signature = await w.signTypedData(td.domain, td.types, td.message);
	const envelope = JSON.parse(JSON.stringify({
		v: 1, type: "pwn.offer", chainId: 296, loanContract: D.simpleLoan, proposalContract: D.elasticProposal,
		proposal: p, proposalHash: await elasticProposals.getProposalHash(p), signature
	}, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

	const problem = await verifyOffer(envelope);
	assert.equal(problem, "lender lacks credit");
	assert.doesNotMatch(String(problem), /revert/i);
});

// The ED25519 lend path publishes an envelope with no signature, valid only because makeProposal recorded the hash.
// While it is not recorded, verifyOffer must say so rather than reporting a generic bad signature.
test("an unsigned offer is rejected until it is made on-chain", async () => {
	const w = ethers.Wallet.createRandom();
	const nonce = BigInt(ethers.hexlify(ethers.randomBytes(16)));
	const p = {
		collateralCategory: 0, collateralAddress: D.testTokens.WHBAR.address, collateralId: 0n,
		checkCollateralStateFingerprint: false, collateralStateFingerprint: ethers.ZeroHash,
		creditAddress: D.testTokens.USDC.address,
		creditPerCollateralUnit: (10n ** 6n * 10n ** 38n) / (25n * 10n ** 8n),
		minCreditAmount: 1_000_000n, availableCreditLimit: 20_000_000n,
		utilizedCreditId: ethers.keccak256(ethers.toBeHex(nonce, 32)),
		fixedInterestAmount: 0n, accruingInterestAPR: 1000, durationOrDate: 259_200,
		expiration: BigInt(Math.floor(Date.now() / 1000) + 86_400),
		allowedAcceptor: ethers.ZeroAddress, proposer: w.address,
		proposerSpecHash: await loan.getLenderSpecHash({ sourceOfFunds: w.address }),
		isOffer: true, refinancingLoanId: 0n, nonceSpace: 0n, nonce, loanContract: D.simpleLoan
	};
	const envelope = JSON.parse(JSON.stringify({
		v: 1, type: "pwn.offer", chainId: 296, loanContract: D.simpleLoan, proposalContract: D.elasticProposal,
		proposal: p, proposalHash: await elasticProposals.getProposalHash(p), signature: "0x"
	}, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

	assert.equal(await verifyOffer(envelope), "unsigned and not made on-chain");
});
