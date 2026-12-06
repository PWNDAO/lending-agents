import { createPublicClient, decodeEventLog, http, type Abi } from 'viem';
import { hederaTestnet } from 'viem/chains';
import { HASHSCAN, LOAN, MIRROR, RPC, USDC, WHBAR, loanAbi, tokenAbi } from './config.js';
import type { Account, Hex, Sent } from './steps.js';

// No JSON-RPC batching: Hashio rejects some batches (see scripts/lib/pwn.mjs in the gateway).
export const publicClient = createPublicClient({ chain: hederaTestnet, transport: http(RPC) });

export async function mirror<T>(path: string): Promise<T | null> {
	const r = await fetch(MIRROR + path);
	if (r.status === 404) return null;
	if (!r.ok) throw new Error(`mirror node ${r.status} for ${path}`);
	return (await r.json()) as T;
}

// Null when the address has no Hedera account yet (an unfunded key has no account id, so it cannot sign HAPI transactions).
export async function mirrorAccount(idOrEvm: string): Promise<Account | null> {
	const j = await mirror<{ account: string; evm_address: string; balance: { balance: number } }>(
		`/api/v1/accounts/${idOrEvm}`
	);
	if (!j) return null;
	return { id: j.account, evm: j.evm_address as Hex, tinybars: BigInt(j.balance.balance) };
}

export async function usdcState(accountId: string): Promise<{ associated: boolean; balance: bigint }> {
	const j = await mirror<{ tokens: { balance: number }[] }>(
		`/api/v1/accounts/${accountId}/tokens?token.id=${USDC.id}`
	);
	const t = j?.tokens?.[0];
	return { associated: !!t, balance: t ? BigInt(t.balance) : 0n };
}

export const whbarBalance = (evm: Hex): Promise<bigint> =>
	publicClient.readContract({ address: WHBAR.address, abi: tokenAbi, functionName: 'balanceOf', args: [evm] });

export type Asset = { assetAddress: Hex; amount: bigint };
export type Loan = {
	id: bigint;
	status: number;
	startTimestamp: number;
	borrower: Hex;
	credit: Asset;
	collateral: Asset;
	defaultTimestamp: number;
	accruingInterestAPR: number;
};

// getLOAN decodes as a 12-item array in viem, not an object. A repaid loan (status 0) comes back zeroed.
export async function getLoan(id: bigint): Promise<Loan> {
	const l = (await publicClient.readContract({
		address: LOAN.address,
		abi: loanAbi,
		functionName: 'getLOAN',
		args: [id]
	})) as unknown as readonly unknown[];
	const asset = (v: unknown): Asset => {
		const a = v as { assetAddress: Hex; amount: bigint };
		return { assetAddress: a.assetAddress, amount: a.amount };
	};
	return {
		id,
		status: Number(l[0]),
		startTimestamp: Number(l[1]),
		defaultTimestamp: Number(l[2]),
		borrower: l[3] as Hex,
		accruingInterestAPR: Number(l[6]),
		credit: asset(l[8]),
		collateral: asset(l[9])
	};
}

export const repaymentAmount = (id: bigint): Promise<bigint> =>
	publicClient.readContract({
		address: LOAN.address,
		abi: loanAbi,
		functionName: 'loanRepaymentAmount',
		args: [id]
	}) as Promise<bigint>;

// The LOANCreated id from the createLOAN receipt. Other contracts' events in the same receipt are ignored.
export function loanCreatedFrom(logs: Sent['logs']): bigint | null {
	for (const log of logs) {
		if (log.address.toLowerCase() !== LOAN.address.toLowerCase()) continue;
		try {
			const e = decodeEventLog({
				abi: loanAbi,
				topics: log.topics as [Hex, ...Hex[]],
				data: log.data
			}) as unknown as {
				eventName: string;
				args: { loanId: bigint };
			};
			if (e.eventName === 'LOANCreated') return e.args.loanId;
		} catch {
			// not one of our events
		}
	}
	return null;
}

type MirrorLog = { data: string; topics: string[]; timestamp: string };

// Every page of the loan contract's logs, filtered in the browser: topic filters need a <= 7-day timestamp range.
export async function myLoans(evm: Hex) {
	const logs: MirrorLog[] = [];
	let url: string | null = `/api/v1/contracts/${LOAN.id}/results/logs?order=desc&limit=100`;
	while (url) {
		const page: { logs: MirrorLog[]; links?: { next?: string } } | null = await mirror(url);
		if (!page) break;
		logs.push(...page.logs);
		url = page.links?.next ?? null;
	}
	const out: { loanId: bigint; credit: Asset; collateral: Asset; at: string }[] = [];
	for (const log of logs) {
		let e: { eventName: string; args: { loanId: bigint; terms: { borrower: Hex } } };
		try {
			e = decodeEventLog({
				abi: loanAbi,
				topics: log.topics as [Hex, ...Hex[]],
				data: log.data as Hex
			}) as unknown as typeof e;
		} catch {
			continue;
		}
		if (e.eventName !== 'LOANCreated' || e.args.terms.borrower.toLowerCase() !== evm.toLowerCase()) continue;
		// The event carries the terms, so the amounts do not need a second round trip per loan.
		const terms = e.args.terms as unknown as {
			credit: { assetAddress: Hex; amount: bigint };
			collateral: { assetAddress: Hex; amount: bigint };
		};
		out.push({
			loanId: e.args.loanId,
			credit: { assetAddress: terms.credit.assetAddress, amount: terms.credit.amount },
			collateral: { assetAddress: terms.collateral.assetAddress, amount: terms.collateral.amount },
			at: log.timestamp
		});
	}
	return out;
}

// `0.0.1001@1796499130.123456789` (the SDK's id) to `0.0.1001-1796499130-123456789` (the mirror node's).
// Only the separators around the seconds and nanos become dashes; the account's own dots must stay.
export const toMirrorTxId = (id: string): string => {
	const at = id.lastIndexOf('@');
	if (at < 0) return id; // already a mirror id, or a consensus timestamp
	return `${id.slice(0, at)}-${id.slice(at + 1).replace('.', '-')}`;
};

// Mirror-node result for a consensus timestamp or transaction id; null while it is not indexed yet.
export async function mirrorResult(
	txId: string
): Promise<{ result: string; timestamp: string } | null> {
	const j = await mirror<{ transactions: { result: string; consensus_timestamp: string }[] }>(
		`/api/v1/transactions/${toMirrorTxId(txId)}`
	);
	const t = j?.transactions?.[0];
	return t ? { result: t.result, timestamp: t.consensus_timestamp } : null;
}

export async function waitMirrorResult(
	txId: string,
	timeoutMs = 120_000
): Promise<{ result: string; timestamp: string } | 'pending'> {
	const until = Date.now() + timeoutMs;
	for (;;) {
		const r = await mirrorResult(txId);
		if (r) return r;
		if (Date.now() > until) return 'pending';
		await new Promise((res) => setTimeout(res, 2000));
	}
}

// Contract logs of a transaction; [] for a non-contract transaction (mirror node answers 404).
export async function contractLogs(txId: string): Promise<Sent['logs']> {
	const r = await fetch(`${MIRROR}/api/v1/contracts/results/${toMirrorTxId(txId)}/logs`);
	if (r.status === 404) return [];
	if (!r.ok) throw new Error(`mirror node ${r.status} for contract logs`);
	const j = (await r.json()) as { logs: Sent['logs'] };
	return j.logs;
}

// HBAR/USD for the USD column and the LTV. Same sources and order as scripts/lib/quote.mjs (CoinGecko, then the
// network exchange rate); both answer CORS, so this works from a page opened off disk. Cached 60 s.
let priceCache: { usd: number; source: string; fetched: number } | null = null;
export async function hbarUsd(): Promise<NonNullable<typeof priceCache>> {
	if (priceCache && Date.now() - priceCache.fetched < 60_000) return priceCache;
	try {
		const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=hedera-hashgraph&vs_currencies=usd', {
			signal: AbortSignal.timeout(5000)
		});
		const usd = (await r.json())?.['hedera-hashgraph']?.usd;
		if (!(usd > 0)) throw new Error('no price');
		priceCache = { usd, source: 'coingecko', fetched: Date.now() };
	} catch {
		const j = await (await fetch(`${MIRROR}/api/v1/network/exchangerate`, { signal: AbortSignal.timeout(5000) })).json();
		const rate = j.current_rate;
		priceCache = {
			usd: rate.cent_equivalent / rate.hbar_equivalent / 100,
			source: 'hedera network exchange rate',
			fetched: Date.now()
		};
	}
	return priceCache;
}
