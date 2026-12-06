// Loan quotes from the live PWN offers on HCS, for the x402 gateway (x402-gateway.mjs).
// Read-only and key-free: it reads the offers topic, checks each elastic offer on-chain the same way
// borrower-kit/borrow.mjs does (plus the lender's allowance), and prices HBAR to describe the loan in USD.
import { ethers } from "ethers";
import fs from "fs";
import { accruedInterest, collateralFor, creditFor } from "./loan-math.mjs";

const D = JSON.parse(fs.readFileSync(new URL("../../deployments/hedera-testnet.json", import.meta.url)));
const ABI = JSON.parse(fs.readFileSync(new URL("../../borrower-kit/abi.json", import.meta.url)));
const MIRROR = process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const RPC = process.env.HEDERA_RPC_URL ?? "https://testnet.hashio.io/api";

const provider = new ethers.JsonRpcProvider(RPC, 296, { staticNetwork: true });
const elastic = new ethers.Contract(D.elasticProposal, ABI.elasticProposal, provider);
const utilized = new ethers.Contract(D.utilizedCredit, ["function utilizedCredit(address,bytes32) view returns (uint256)"], provider);
const revoked = new ethers.Contract(D.revokedNonce, ["function isNonceUsable(address,uint256,uint256) view returns (bool)"], provider);
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)"];

export const TOKENS = {
  USDC: { symbol: "USDC", decimals: 6, address: D.testTokens.USDC.address },
  WHBAR: { symbol: "WHBAR", decimals: 8, address: D.testTokens.WHBAR.address },
};
const byAddress = (a) => Object.values(TOKENS).find(t => t.address.toLowerCase() === a?.toLowerCase());
const fmt = (v, d) => ethers.formatUnits(v, d);

// --- HBAR price: CoinGecko, falling back to the Hedera network exchange rate (mirror node). Cached 60 s.
let priceCache = null;
export async function hbarUsd() {
  if (priceCache && Date.now() - priceCache.fetched < 60_000) return priceCache;
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=hedera-hashgraph&vs_currencies=usd", { signal: AbortSignal.timeout(5000) });
    const usd = (await r.json())?.["hedera-hashgraph"]?.usd;
    if (!(usd > 0)) throw new Error("no price");
    priceCache = { usd, source: "coingecko", fetched: Date.now() };
  } catch {
    const j = await (await fetch(`${MIRROR}/api/v1/network/exchangerate`, { signal: AbortSignal.timeout(5000) })).json();
    const r = j.current_rate;
    priceCache = { usd: r.cent_equivalent / r.hbar_equivalent / 100, source: "hedera network exchange rate", fetched: Date.now() };
  }
  return priceCache;
}

// --- Offers topic, chunks joined (messages over 1024 bytes are split). Cached 30 s.
let topicCache = null;
async function readOffers({ fresh = false } = {}) {
  if (!fresh && topicCache && Date.now() - topicCache.fetched < 30_000) return topicCache.list;
  const raw = [];
  for (let url = `${MIRROR}/api/v1/topics/${D.offersTopic}/messages?order=asc&limit=100`; url;) {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`offers topic returned HTTP ${response.status}`);
    const j = await response.json();
    if (!Array.isArray(j.messages)) throw new Error("invalid offers topic response");
    raw.push(...j.messages);
    url = j.links?.next ? MIRROR + j.links.next : null;
  }
  const groups = new Map();
  for (const m of raw) {
    const ci = m.chunk_info, key = ci ? `${ci.initial_transaction_id.account_id}@${ci.initial_transaction_id.transaction_valid_start}` : m.sequence_number;
    if (!groups.has(key)) groups.set(key, { total: ci?.total ?? 1, parts: [] });
    groups.get(key).parts.push(m);
  }
  const list = [];
  for (const { total, parts } of groups.values()) {
    if (parts.length < total) continue;
    parts.sort((a, b) => (a.chunk_info?.number ?? 1) - (b.chunk_info?.number ?? 1));
    try {
      const body = JSON.parse(Buffer.concat(parts.map(p => Buffer.from(p.message, "base64"))).toString("utf8"));
      if (body?.type === "pwn.offer") list.push({ seq: parts[0].sequence_number, body });
    } catch {}
  }
  topicCache = { list, fetched: Date.now() };
  return list;
}

// Usable elastic USDC/WHBAR offer -> { seq, p, max, credit, coll, signature }, or null. Mirrors borrower-kit checkOffer,
// including the credit allowance that createLOAN can draw from the lender.
async function checkOffer({ seq, body: m }, now) {
  try {
    if (m.chainId !== 296 || m.proposalContract?.toLowerCase() !== D.elasticProposal.toLowerCase()) return null;
    const p = m.proposal, credit = byAddress(p.creditAddress), coll = byAddress(p.collateralAddress);
    if (!p.isOffer || p.loanContract?.toLowerCase() !== D.simpleLoan.toLowerCase()) return null;
    if (!credit || !coll || credit === coll || BigInt(p.expiration) <= now) return null;
    if ((await elastic.getProposalHash(p)) !== m.proposalHash) return null;
    // An offer made on-chain (makeProposal, the ED25519 path) needs no signature: PWN checks proposalsMade first.
    if (!(await elastic.proposalsMade(m.proposalHash).catch(() => false))) {
      if (!m.signature || m.signature === "0x") return null;
      if (ethers.recoverAddress(m.proposalHash, m.signature).toLowerCase() !== p.proposer.toLowerCase()) return null;
    }
    if (!(await revoked.isNonceUsable(p.proposer, p.nonceSpace, p.nonce))) return null;
    const token = new ethers.Contract(credit.address, ERC20, provider);
    const [used, balance, allowance] = await Promise.all([
      utilized.utilizedCredit(p.proposer, p.utilizedCreditId), token.balanceOf(p.proposer), token.allowance(p.proposer, D.simpleLoan)]);
    const left = BigInt(p.availableCreditLimit) > 0n ? BigInt(p.availableCreditLimit) - used : balance;
    const max = [left, balance, allowance].reduce((a, b) => (a < b ? a : b));
    if (max < BigInt(p.minCreditAmount)) return null;
    return { seq, p, max, credit, coll, signature: m.signature };
  } catch { return null; }
}

// The sequence number of an offer already on the topic with this proposal hash, or null. Read fresh, not from the
// 30 s cache: the relay uses it to refuse publishing the same offer twice.
export async function publishedSeq(proposalHash) {
  const h = String(proposalHash).toLowerCase();
  const now = BigInt(Math.floor(Date.now() / 1000));
  for (const offer of await readOffers({ fresh: true })) {
    if (offer.body.v === 1 && String(offer.body.proposalHash).toLowerCase() === h && await checkOffer(offer, now)) {
      return offer.seq;
    }
  }
  return null;
}

let offersCache = null;
async function liveOffers() {
  if (offersCache && Date.now() - offersCache.fetched < 30_000) return offersCache.list;
  const now = BigInt((await provider.getBlock("latest")).timestamp);
  const list = (await Promise.all((await readOffers()).map(o => checkOffer(o, now)))).filter(Boolean);
  offersCache = { list, fetched: Date.now() };
  return list;
}

// Live offers for the borrower web app (GET /ui/data): the verified list /v1/quote prices, plus the signed
// proposal and signature a browser needs to build createLOAN itself. Free; the gateway signs nothing.
// `source` says where the offer can be read: the HCS topic (sequence number), the topic's message URL, and the
// mirror node to resolve it against. Any client — this app or another — can rebuild the offer from that alone
// and re-verify it, rather than trusting this response.
// `open` is the deep link an agent hands a human: the app page for this offer with the amount prefilled. It is
// absent when the request gives no absolute app URL (a caller behind an unknown origin cannot be linked to).
export async function offersView({ appUrl } = {}) {
  const [price, offers] = await Promise.all([hbarUsd(), liveOffers()]);
  const mirror = MIRROR;
  return {
    network: "hedera:testnet", protocol: "PWN v1.3", offersTopic: D.offersTopic,
    ...(appUrl && { app: appUrl }),
    hbarUsd: { price: price.usd, source: price.source, at: new Date(price.fetched).toISOString() },
    offers: offers.map(({ seq, p, max, credit, coll, signature }) => {
      const amount = BigInt(p.minCreditAmount) < max ? BigInt(p.minCreditAmount) : max;
      return {
        offer: seq, credit: credit.symbol, collateral: coll.symbol, max: String(max), proposal: p, signature,
        source: {
          kind: "hcs", topic: D.offersTopic, seq, mirror,
          messages: `${mirror}/api/v1/topics/${D.offersTopic}/messages?sequenceNumber=${seq}`,
          note: "read the chunked messages from `seq` on, join them, and verify as docs/offer-format.md describes",
        },
        ...(appUrl && { open: `${appUrl}/#/offer/${seq}?amount=${fmt(amount, credit.decimals)}` }),
      };
    }),
  };
}

const SYMBOL = { USDC: "USDC", HBAR: "WHBAR", WHBAR: "WHBAR" };
const shown = (t) => (t.symbol === "WHBAR" ? "HBAR" : t.symbol); // borrower-kit wraps and unwraps for the borrower

// Validate the quote request body. Returns { error } or the normalised request.
export function parseQuoteRequest(b) {
  const borrow = SYMBOL[String(b?.borrow ?? "").toUpperCase()];
  if (!borrow) return { error: 'borrow must be "USDC" or "HBAR"' };
  const has = (k) => b[k] !== undefined && b[k] !== null && b[k] !== "";
  if (has("amount") === has("collateral")) return { error: "give exactly one of amount (what you borrow) or collateral (what you lock)" };
  const value = String(has("amount") ? b.amount : b.collateral);
  if (!/^\d+(\.\d+)?$/.test(value) || Number(value) <= 0) return { error: "amount/collateral must be a positive decimal string" };
  if (b.borrower !== undefined && !ethers.isAddress(b.borrower)) return { error: "borrower must be an EVM address (0x…)" };
  return { borrow, by: has("amount") ? "amount" : "collateral", value, borrower: b.borrower ? ethers.getAddress(b.borrower) : null };
}

// Build loan options for a parsed request. Deterministic; an optional LLM summary is added by the gateway.
// The counterpart of `open` for a lender: the /ui/#/lend link prefilled with terms. Re-exported so a skill or an
// agent gets it from the same place as the borrower links, without importing the builder directly.
export { lendLink } from "./lend-link.mjs";

export async function quote(req, { appUrl } = {}) {
  const [price, offers] = await Promise.all([hbarUsd(), liveOffers()]);
  const usd = (t, units) => Number(fmt(units, t.decimals)) * (t.symbol === "USDC" ? 1 : price.usd);
  const options = [];
  for (const o of offers) {
    const { p, credit, coll } = o;
    if (credit.symbol !== req.borrow) continue;
    if (p.allowedAcceptor !== ethers.ZeroAddress && p.allowedAcceptor.toLowerCase() !== req.borrower?.toLowerCase()) continue;
    const cpcu = BigInt(p.creditPerCollateralUnit);
    let amount;
    try {
      amount = req.by === "amount" ? ethers.parseUnits(req.value, credit.decimals)
        : creditFor(ethers.parseUnits(req.value, coll.decimals), cpcu);
      // From collateral: round the credit down to 0.01 so the quote reads "49.99 HBAR", not "49.99999999 HBAR".
      if (req.by === "collateral") { const step = 10n ** BigInt(credit.decimals - 2); amount -= amount % step; }
    } catch { continue; } // more decimals than the token has
    let note = null;
    if (amount > o.max) { note = `capped at the offer's remaining ${fmt(o.max, credit.decimals)} ${shown(credit)}`; amount = o.max; }
    if (amount < BigInt(p.minCreditAmount)) continue;
    const lock = collateralFor(amount, cpcu);
    const duration = Number(p.durationOrDate);
    const interest = accruedInterest(amount, p.accruingInterestAPR, duration);
    const repay = amount + interest;
    const lockUsd = usd(coll, lock), repayUsd = usd(credit, repay), creditUsd = usd(credit, amount);
    // No price-based liquidation: at maturity the borrower repays or walks away and the lender keeps the collateral.
    const walkAway = coll.symbol === "WHBAR"
      ? { hbarUsdBelow: +(Number(fmt(repay, 6)) / Number(fmt(lock, 8))).toFixed(6),
          meaning: "below this HBAR price, keeping the USDC beats repaying (a put on the locked HBAR)" }
      : { hbarUsdAbove: +(Number(fmt(lock, 6)) / Number(fmt(repay, 8))).toFixed(6),
          meaning: "above this HBAR price, keeping the borrowed HBAR beats repaying (the USDC collateral caps the loss on a short)" };
    walkAway.moveFromNowPercent = +(((walkAway.hbarUsdBelow ?? walkAway.hbarUsdAbove) / price.usd - 1) * 100).toFixed(1);
    options.push({
      offer: o.seq, lender: p.proposer, reservedForYou: p.allowedAcceptor !== ethers.ZeroAddress,
      borrow: `${fmt(amount, credit.decimals)} ${shown(credit)}`, lock: `${fmt(lock, coll.decimals)} ${shown(coll)}`,
      aprPercent: Number(p.accruingInterestAPR) / 100, termDays: +(duration / 86400).toFixed(2),
      interestAtTerm: `${fmt(interest, credit.decimals)} ${shown(credit)}`, repayAtTerm: `${fmt(repay, credit.decimals)} ${shown(credit)}`,
      usd: { borrowed: +creditUsd.toFixed(4), collateral: +lockUsd.toFixed(4), repayAtTerm: +repayUsd.toFixed(4) },
      ltvPercent: +(creditUsd / lockUsd * 100).toFixed(1), walkAway,
      offerValidUntil: new Date(Number(p.expiration) * 1000).toISOString(),
      take: `cd borrower-kit && PRIVATE_KEY=0x… node borrow.mjs borrow ${o.seq} ${fmt(amount, credit.decimals)}`,
      ...(appUrl && { open: `${appUrl}/#/offer/${o.seq}?amount=${fmt(amount, credit.decimals)}` }),
      ...(note && { note }),
    });
  }
  // Cheapest first: lowest interest per unit borrowed, then the most collateral-efficient (lowest LTV last).
  options.sort((a, b) => a.aprPercent - b.aprPercent || b.ltvPercent - a.ltvPercent);
  return {
    network: "hedera:testnet", protocol: "PWN v1.3", offersTopic: D.offersTopic,
    hbarUsd: { price: price.usd, source: price.source, at: new Date(price.fetched).toISOString() },
    request: req, options, best: options[0]?.offer ?? null,
    terms: "Interest accrues per minute and you can repay early. No price-based liquidation: miss the due date and the lender keeps the collateral. Indicative until accepted; borrower-kit re-checks the offer on-chain before createLOAN.",
  };
}
