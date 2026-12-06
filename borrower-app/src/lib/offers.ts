// Offers without the gateway: read the HCS topic from the mirror node and verify each offer in the browser.
// Same checks as checkOffer in scripts/lib/quote.mjs, so a locally built page trusts nothing it did not verify:
// the proposal hash, the proposer's signature, the nonce, the credit left, and the lender's balance + allowance.
// Nothing here needs a server, which is what lets the app build to plain files and open from disk.
import { resolve } from '$app/paths';
import { formatUnits, recoverAddress, type Abi } from 'viem';
import {
	ELASTIC,
	LOAN,
	MIRROR,
	OFFERS_TOPIC,
	OFFERS_URL,
	REVOKED,
	UTILIZED,
	creditAbi,
	elasticAbi,
	revokedAbi,
	utilizedAbi
} from './config.js';
import { hbarUsd, mirror, publicClient } from './chain.js';
import { tokenByAddress, tokenOf, type LiveOffer, type OffersData, type Proposal } from './pwn.js';
import type { Hex } from './steps.js';
type Chunk = {
	sequence_number: number;

	message: string;
	chunk_info?: { total: number; number: number; initial_transaction_id: { account_id: string; transaction_valid_start: string } };
};
type OfferMessage = { chainId?: number; proposalContract?: string; proposal: Proposal; signature: Hex };

// Every message on the topic, with chunked ones rejoined: a long offer travels as several messages.
async function readMessages(topic: string): Promise<{ seq: number; body: OfferMessage }[]> {
	const raw: Chunk[] = [];
	let url: string | null = `/api/v1/topics/${topic}/messages?order=asc&limit=100`;
	while (url) {
		const reply: { messages: Chunk[]; links?: { next?: string } } | null = await mirror(url);
		if (!reply) break;
		raw.push(...reply.messages);
		url = reply.links?.next ?? null;
	}

	const groups = new Map<string, Chunk[]>();
	for (const m of raw) {
		const ci = m.chunk_info;
		const key = ci ? `${ci.initial_transaction_id.account_id}@${ci.initial_transaction_id.transaction_valid_start}` : `m${m.sequence_number}`;
		const group = groups.get(key) ?? [];
		group.push(m);
		groups.set(key, group);
	}

	const out: { seq: number; body: OfferMessage }[] = [];
	for (const parts of groups.values()) {
		if (parts.length < (parts[0].chunk_info?.total ?? 1)) continue; // still being written
		parts.sort((a, b) => (a.chunk_info?.number ?? 1) - (b.chunk_info?.number ?? 1));
		// Join the bytes before decoding, as the gateway does: a multi-byte character can straddle two chunks.
		const bytes = Uint8Array.from(parts.flatMap((p) => Array.from(atob(p.message), (c) => c.charCodeAt(0))));
		const text = new TextDecoder().decode(bytes);
		try {
			const body = JSON.parse(text);
			if (body?.type === 'pwn.offer') out.push({ seq: parts[0].sequence_number, body });
		} catch {
			// not JSON, or not an offer
		}
	}
	return out;
}

// One offer, verified on-chain and by signature, or null.
async function checkOffer(seq: number, body: OfferMessage): Promise<LiveOffer | null> {
	try {
		if (body.chainId !== 296 || body.proposalContract?.toLowerCase() !== ELASTIC.toLowerCase()) return null;
		const p = body.proposal;
		if (BigInt(p.expiration) <= BigInt(Math.floor(Date.now() / 1000))) return null;
		if (!p.isOffer || p.loanContract.toLowerCase() !== LOAN.address.toLowerCase()) return null;
		// Only the two known tokens, exactly as quote.mjs: a topic is open to anyone, and an unknown token must not
		// pass as WHBAR.
		const credit = tokenByAddress(p.creditAddress);
		const coll = tokenByAddress(p.collateralAddress);
		if (!credit || !coll || credit === coll) return null;

		const hash = (await publicClient.readContract({
			address: ELASTIC,
			abi: elasticAbi as Abi,
			functionName: 'getProposalHash',
			args: [p as never]
		})) as Hex;
		// PWN skips the signature check for a proposal made on-chain (PWNSimpleLoanProposal.sol:266-272); that is how an
		// ED25519 lender's offer is valid. Only an offer that was not made on-chain must carry a matching signature.
		const made = await publicClient
			.readContract({
				address: ELASTIC,
				abi: elasticAbi as Abi,
				functionName: 'proposalsMade',
				args: [hash]
			})
			.catch(() => false);
		if (!made) {
			if (!body.signature || body.signature === '0x') return null;
			if ((await recoverAddress({ hash, signature: body.signature })).toLowerCase() !== p.proposer.toLowerCase())
				return null;
		}
		if (
			!(await publicClient.readContract({
				address: REVOKED,
				abi: revokedAbi,
				functionName: 'isNonceUsable',
				args: [p.proposer, BigInt(p.nonceSpace), BigInt(p.nonce)]
			}))
		)
			return null;

		// createLOAN pulls the credit from the lender's wallet, so the offer is only as good as its balance and allowance.
		const [used, balance, allowance] = await Promise.all([
			publicClient.readContract({
				address: UTILIZED,
				abi: utilizedAbi,
				functionName: 'utilizedCredit',
				args: [p.proposer, p.utilizedCreditId as Hex]
			}) as Promise<bigint>,
			publicClient.readContract({
				address: credit.address,
				abi: creditAbi,
				functionName: 'balanceOf',
				args: [p.proposer]
			}) as Promise<bigint>,
			publicClient.readContract({
				address: credit.address,
				abi: creditAbi,
				functionName: 'allowance',
				args: [p.proposer, LOAN.address]
			}) as Promise<bigint>
		]);
		const limit = BigInt(p.availableCreditLimit);
		const left = limit > 0n ? limit - used : balance;
		const max = [left, balance, allowance].reduce((a, b) => (a < b ? a : b));
		if (max < BigInt(p.minCreditAmount)) return null;

		return {
			offer: seq,
			credit: credit.symbol as 'USDC' | 'WHBAR',
			collateral: coll.symbol as 'USDC' | 'WHBAR',
			max: String(max),
			signature: body.signature,
			proposal: p
		};
	} catch {
		return null;
	}
}

export async function offersFromTopic(topic = OFFERS_TOPIC): Promise<OffersData> {
	const [price, messages] = await Promise.all([hbarUsd(), readMessages(topic)]);
	const checked = await Promise.all(messages.map((m) => checkOffer(m.seq, m.body)));
	return {
		network: 'hedera:testnet',
		protocol: 'PWN v1.3',
		offersTopic: topic,
		hbarUsd: { price: price.usd, source: price.source, at: new Date(price.fetched).toISOString() },
		offers: checked
			.filter((o): o is LiveOffer => o !== null)
			.map((o) => ({
				...o,
				source: {
					kind: 'hcs' as const,
					topic,
					seq: o.offer,
					mirror: MIRROR,
					messages: `${MIRROR}/api/v1/topics/${topic}/messages?sequenceNumber=${o.offer}`
				}
			}))
	};
}

// The agent's gateway is the source of offers. If it cannot serve them — not deployed to this branch yet, a network
// error, a proxy error page — the page reads and verifies the topic itself, so the app still works. Either way the
// offers come from the agent's topic, never from a copy. `topic` comes from the link, so a shared URL reads the
// same topic it names rather than whatever this build defaults to.
export async function fetchOffers(topic = OFFERS_TOPIC): Promise<OffersData> {
	const hosted =
		topic === OFFERS_TOPIC
			? await fetch(OFFERS_URL, { headers: { accept: 'application/json' } })
					.then(async (r) => (r.ok ? ((await r.json()) as OffersData) : null))
					.catch(() => null)
			: null;
	if (hosted) return hosted;
	const local = await offersFromTopic(topic);
	// Where this build lives: the page's own URL without its query and hash, so the single file keeps its file name
	// (resolving '.' would drop it and link to the folder). resolve() below adds the route as '#/offer/24'.
	const here = new URL(location.href);
	here.search = '';
	here.hash = '';
	const app = here.href;
	return {
		...local,
		app,
		offers: local.offers.map((o) => {
			const min = BigInt(o.proposal.minCreditAmount);
			const max = BigInt(o.max);
			const amount = min < max ? min : max;
			return {
				...o,
				// Both builds use hash routing, so resolve() returns '#/offer/24'. The query goes inside the hash, as in
				// the gateway's links; the offer page reads it from there.
				open: `${app}${resolve('/offer/[seq]', { seq: String(o.offer) })}?topic=${topic}&amount=${formatUnits(amount, tokenOf(o.credit).decimals)}`
			};
		})
	};
}
