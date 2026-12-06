// PWN v1.3 elastic-proposal EIP-712, shared by the gateway and the browser (borrower-app/).
// Pure: no imports, no ethers, no viem — a browser bundle and a Node script use it unchanged.
//
// The domain and types are not guesswork. tests in scripts/test/proposal-712.test.mjs compare the hash this
// produces against getProposalHash() on the deployed contract, which is the only authority on the format:
//   name    "PWNSimpleLoanElasticProposal"   (the constructor argument in the contract source)
//   version "1.1"                            (VERSION constant; NOT the loan contract's 1.3)
// and three fields are packed, not uint256 (uint24 accruingInterestAPR, uint32 durationOrDate, uint40 expiration).
// Getting any of those wrong produces a signature the contract silently rejects.

export const PROPOSAL_NAME = 'PWNSimpleLoanElasticProposal';
export const PROPOSAL_VERSION = '1.1';

// Field order is the struct order in PWNSimpleLoanElasticProposal.sol; changing it changes every hash.
export const PROPOSAL_TYPES = [
	{ name: 'collateralCategory', type: 'uint8' },
	{ name: 'collateralAddress', type: 'address' },
	{ name: 'collateralId', type: 'uint256' },
	{ name: 'checkCollateralStateFingerprint', type: 'bool' },
	{ name: 'collateralStateFingerprint', type: 'bytes32' },
	{ name: 'creditAddress', type: 'address' },
	{ name: 'creditPerCollateralUnit', type: 'uint256' },
	{ name: 'minCreditAmount', type: 'uint256' },
	{ name: 'availableCreditLimit', type: 'uint256' },
	{ name: 'utilizedCreditId', type: 'bytes32' },
	{ name: 'fixedInterestAmount', type: 'uint256' },
	{ name: 'accruingInterestAPR', type: 'uint24' },
	{ name: 'durationOrDate', type: 'uint32' },
	{ name: 'expiration', type: 'uint40' },
	{ name: 'allowedAcceptor', type: 'address' },
	{ name: 'proposer', type: 'address' },
	{ name: 'proposerSpecHash', type: 'bytes32' },
	{ name: 'isOffer', type: 'bool' },
	{ name: 'refinancingLoanId', type: 'uint256' },
	{ name: 'nonceSpace', type: 'uint256' },
	{ name: 'nonce', type: 'uint256' },
	{ name: 'loanContract', type: 'address' }
];

/**
 * The EIP-712 typed-data envelope a wallet signs, as a plain object: pass it to
 * eth_signTypedData_v4 (browser) or signTypedData (viem/ethers) unchanged.
 * @param {{ chainId: number, verifyingContract: string }} domain chain 296 on Hedera testnet
 * @param {Record<string, unknown>} proposal the proposal struct; values may be bigint, string or number
 */
export const proposalTypedData = (domain, proposal) => ({
	domain: {
		name: PROPOSAL_NAME,
		version: PROPOSAL_VERSION,
		chainId: Number(domain.chainId),
		verifyingContract: domain.verifyingContract
	},
	types: { Proposal: PROPOSAL_TYPES },
	primaryType: 'Proposal',
	message: normaliseProposal(proposal)
});

// EIP-712 messages are JSON at the wallet boundary: bigint is not serialisable, so integers become decimal
// strings. A wallet encodes them back to uintN identically. Addresses are lowercased for a stable hash.
const INT = /^u?int/;
/** @param {Record<string, unknown>} p */
const normaliseProposal = (p) =>
	Object.fromEntries(
		PROPOSAL_TYPES.map(({ name, type }) => {
			const v = p[name];
			if (type === 'bool') return [name, Boolean(v)];
			if (type === 'address') return [name, String(v).toLowerCase()];
			if (INT.test(type)) return [name, typeof v === 'bigint' ? v.toString() : String(v)];
			return [name, v];
		})
	);
