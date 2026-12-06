import { parseAbi, type Abi } from 'viem';
import deployments from '../../../deployments/hedera-testnet.json';
import abis from '../../../borrower-kit/abi.json';
import site from '../../../deployments/site.json';
import type { Hex } from './steps.js';

export const RPC = 'https://testnet.hashio.io/api';
export const MIRROR = 'https://testnet.mirrornode.hedera.com';
export const HASHSCAN = 'https://hashscan.io/testnet';
// The agent's deployed gateway is the source of offers. Served from that same host a relative path would do; a
// local dev server or a standalone build asks the agent directly (the gateway sends CORS on /ui/data).
// The URL lives in deployments/site.json so a new domain is one edit; VITE_GATEWAY still overrides for a local
// gateway, e.g. VITE_GATEWAY=http://localhost:8402.
export const GATEWAY: string = import.meta.env.VITE_GATEWAY ?? site.gateway.replace(/\/$/, '');
export const OFFERS_URL = `${GATEWAY}/ui/data`;
export const REOWN_PROJECT_ID = '3ebfeca66b0cc48c446ee4816a5c8e69'; // public WalletConnect/Reown project ID
export const ZERO: Hex = '0x0000000000000000000000000000000000000000';

export const LOAN = {
	address: deployments.simpleLoan as Hex,
	id: deployments.simpleLoanContractId
}; // 0.0.11717026
export const ELASTIC = deployments.elasticProposal as Hex;
// The Hedera contract id for the elastic proposal. Its EVM address is NOT a long-zero form (verified against the
// mirror node), so the id cannot be derived from it and has to come from the deployment file, like the loan's.
export const ELASTIC_ID = (deployments as { elasticProposalContractId?: string }).elasticProposalContractId ?? '';
export const USDC = {
	address: deployments.testTokens.USDC.address as Hex,
	id: deployments.testTokens.USDC.tokenId,
	decimals: 6,
	symbol: 'USDC',
	hts: true
} as const; // 0.0.429274
export const WHBAR = {
	address: deployments.testTokens.WHBAR.address as Hex,
	id: deployments.testTokens.WHBAR.contractId,
	decimals: 8,
	symbol: 'WHBAR',
	hts: false
} as const; // 0.0.5816542

export const loanAbi = abis.loan as Abi;
export const elasticAbi = abis.elasticProposal as Abi;
export const tokenAbi = parseAbi([
	'function approve(address,uint256) returns (bool)',
	'function balanceOf(address) view returns (uint256)',
	'function associate() returns (int64)',
	'function deposit() payable',
	'function withdraw(uint256)'
]);

// Verification reads for a browser-built page (offers.ts): the lender's credit still available, its nonce still usable.
export const REVOKED = deployments.revokedNonce as Hex;
export const UTILIZED = deployments.utilizedCredit as Hex;
export const OFFERS_TOPIC = deployments.offersTopic;
export const creditAbi = parseAbi([
	'function balanceOf(address) view returns (uint256)',
	'function allowance(address,address) view returns (uint256)'
]);
export const revokedAbi = parseAbi(['function isNonceUsable(address,uint256,uint256) view returns (bool)']);
export const utilizedAbi = parseAbi(['function utilizedCredit(address,bytes32) view returns (uint256)']);

// Same limits as borrower-kit/borrow.mjs GAS (measured on testnet; Hedera charges at least 80% of the limit).
export const GAS = {
	associate: 1_000_000,
	deposit: 100_000,
	approveErc20: 100_000,
	approveHts: 1_000_000,
	create: 700_000,
	repay: 1_200_000,
	withdraw: 100_000
};
export const HBAR_FEE_RESERVE = 500_000_000n; // 5 HBAR in tinybars, kept for fees like borrow.mjs
