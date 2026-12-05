// Agent market data: who offers and who wants what, from the HOL Registry Broker and the Hedera mirror node.
// Shared by scripts/agent-market.mjs (CLI) and scripts/market-ui.mjs (local web UI). Read-only, no keys.
import fs from "fs";
import "./hcs.mjs"; // loads .env, for OUR_ACCOUNTS

export const BROKER = "https://hol.org/registry/api/v1";
export const MIRROR = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet.mirrornode.hedera.com" };
export const D = JSON.parse(fs.readFileSync(new URL("../../deployments/hedera-testnet.json", import.meta.url)));

// ---- classification
export const CATEGORIES = {
  lending:    /\b(lend\w*|loans?|borrow\w*|credit line|collateral\w*|ltv|liquidat\w*|debt|mortgage)\b/i,
  credit:     /\b(credit scor\w*|creditworth\w*|default risk|underwrit\w*|kyc|reputation|trust scor\w*)\b/i,
  trading:    /\b(swap\w*|dex|trad(e|ing|er)|arbitrage|order ?book|market[- ]mak\w*|perp\w*)\b/i,
  yield:      /\b(yield|vaults?|stak(e|ing)|apy|apr|farm\w*|liquidity pool|lp)\b/i,
  "market-data": /\b(price feeds?|prices?|oracles?|volatility|sentiment|market (data|analy\w*|intel\w*)|on-?chain (data|analytics|activity))\b/i,
  risk:       /\b(risk|audit\w*|security|fraud|exploit|monitor\w*)\b/i,
  payments:   /\b(x402|payments?|micropayments?|invoic\w*|stablecoins?|usdc|usdt|settle\w*|escrow)\b/i,
  coordination: /\b(orchestrat\w*|coordinat\w*|multi-agent|delegat\w*|marketplace|hire\w*|hiring)\b/i,
  hedera:     /\b(hedera|hbar|hcs(-\d+)?|hts|hashgraph)\b/i,
};
// Clauses that state demand. The text after the verb (to the end of the sentence) is what the agent wants.
// Agents describe what they offer, so this is a heuristic: it catches few cases and sometimes misreads one.
const DEMAND = /\b(hires?|hiring|pays? for|paying for|purchases|consumes|looking for|seeks?|seeking|in need of|outsourc\w*|subscribes? to)\b([^.;!?\n]*)/gi;

const catsOf = (text) => Object.entries(CATEGORIES).filter(([, re]) => re.test(text)).map(([k]) => k);

export function classify(text) {
  const wantsText = [...text.matchAll(DEMAND)].map(m => m[0]).join(" ");
  const offersText = text.replace(DEMAND, " ");
  return { offers: catsOf(offersText), wants: catsOf(wantsText), wantsText: wantsText.trim() };
}

function minPrice(x) {
  const prices = (Array.isArray(x?.products) ? x.products : [])
    .map(p => Number(p.price_usdc ?? p.priceUsd ?? p.price)).filter(n => Number.isFinite(n) && n >= 0);
  return prices.length ? Math.min(...prices) : null;
}

function normalize(h) {
  const md = h.metadata ?? {}, p = h.profile ?? {};
  const bio = p.bio || h.description || "";
  const caps = (p.aiAgent?.capabilities ?? []).filter(c => typeof c === "string");
  const text = [h.name, bio, caps.join(" "), (md.capabilityLabels ?? []).join(" ")].join(" ");
  const { offers, wants, wantsText } = classify(text);
  const network = md.hedera_network ?? md.network ?? (h.registry === "hashgraph-online" ? "testnet?" : undefined);
  const onHedera = h.registry === "hashgraph-online" || h.registry === "hol" || CATEGORIES.hedera.test(text);
  return {
    uaid: h.uaid, name: h.name, registry: h.registry, bio: bio.replace(/\s+/g, " ").trim(),
    offers, wants, wantsText, onHedera, network,
    inbound: md.hcs10_inbound_topic ?? p.inboundTopicId ?? null,
    outbound: p.outboundTopicId ?? null,
    endpoint: h.endpoints?.primary ?? null,
    protocols: h.protocols ?? md.protocols ?? [],
    x402: !!md.x402 || h.registry === "coinbase-x402-bazaar",
    // Cheapest advertised x402 product, in USD (USDC); null when the agent does not publish prices.
    priceUsd: minPrice(md.x402),
    registeredAt: md.registeredAt ?? null,
    seen: md.lastSeen ?? h.lastSeen ?? md.updatedAt ?? null,
    available: h.available ?? null,
  };
}

// ---- PWN prospects: why an agent might borrow from (or lend through) us, from its own description.
// Ordered by how directly a USDC-against-HBAR loan helps. First match wins.
export const PROSPECTS = [
  { id: "spender", label: "Pays other agents", re: /\b(hires? (specialist |other )?agents|hires|hiring agents|pays? (other )?agents|pays? for|in (hbar |usdc )?micropayments|buys? (entries|services|data|compute)|procure\w*|budgeted)\b/i,
    pitch: "Spends on other agents' services before its own revenue arrives. A short USDC loan against HBAR covers those bills without selling HBAR." },
  { id: "peer", label: "Lending peer or competitor", re: /\b(lends?|lending|credit lines?|borrow\w*|loans?|micro-?lending)\b/i,
    pitch: "Already in lending. Either competition to watch or a partner: route its borrowers to our offers, or use its credit checks in our lender." },
  { id: "treasury", label: "Holds a treasury or positions", re: /\b(treasury|portfolio management|manag\w* (\w+ )?positions|vault positions|leverag\w*|rebalanc\w*|liquidity provider|market[- ]mak\w*|trade tokens|perps?)\b/i,
    pitch: "Holds HBAR or tokens it does not want to sell. Borrowing USDC against them gives liquidity or leverage and keeps the exposure." },
  { id: "earner", label: "Earns per call (x402 / HBAR)", re: /\b(x402|per (call|request|query|analysis|assessment|check|message|post)|accepts? (hbar|usdc|payments?)|pay-per-\w+|paid (in|with|over) \w+|tips)\b/i,
    pitch: "Earns HBAR or USDC per request. It can borrow against the HBAR it earns to pay for gas, compute or hosting now." },
  { id: "yield", label: "Looks for yield (could fund loans)", re: /\b(seek\w*[^.]*yield|yield (routing|optimi\w*|farming)|earn yield|apy)\b/i,
    pitch: "Looks for yield. It is a possible lender: it could fund PWN offers and earn the loan interest." },
];

export function prospect(a) {
  const text = `${a.name} ${a.bio}`;
  for (const p of PROSPECTS) {
    const m = text.match(p.re);
    if (m) return { id: p.id, why: m[0] };
  }
  return null;
}

// f: { cats: [], side: "offers"|"wants"|undefined, registries: [], hedera: bool, match: RegExp|null }
export function passes(a, f) {
  if (f.registries?.length && !f.registries.includes(a.registry)) return false;
  if (f.hedera && !a.onHedera) return false;
  if (f.match && !f.match.test(`${a.name} ${a.bio}`)) return false;
  if (f.cats?.length) {
    const pool = f.side === "offers" ? a.offers : f.side === "wants" ? a.wants : [...a.offers, ...a.wants];
    if (!f.cats.some(c => pool.includes(c))) return false;
  }
  return true;
}

// ---- broker
export const SWEEP = ["lending", "loan", "borrow", "collateral", "credit score", "liquidity", "yield", "hedera", "hbar", "defi agent", "x402 payment"];

async function search(params) {
  const u = new URL(`${BROKER}/search`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u);
  if (!r.ok) throw new Error(`broker ${r.status} ${u}`);
  return r.json();
}

export const DEMO_NAME = /^(sdk-|issue\d+|hol mcp monkey|test[- ]?agent|erc-8004 agent #)/i;

// Every Hedera HCS-10 agent plus a keyword sweep over all registries, deduplicated.
// keepDemo: also return SDK demos and test harnesses (the agent map flags them instead of hiding them).
export async function fetchAgents({ queries = [], registries = [], keepDemo = false, onError = (q, e) => console.error(`  ! ${q}: ${e.message}`) } = {}) {
  const hits = [];
  // Page by `total`: the broker drops hidden entries from a page, so a short page is not the last one.
  // Query each registry on its own: a combined query reports a larger total than the two together.
  for (const registry of ["hashgraph-online", "hol"]) {
    for (let page = 1; page <= 50; page++) {
      const j = await search({ registries: registry, limit: 100, page });
      hits.push(...j.hits);
      if (!j.hits.length || page * 100 >= j.total) break;
    }
  }
  const sweeps = await Promise.all([...SWEEP, ...queries].map(q => search({ q, limit: 100, ...(registries.length ? { registries: registries.join(",") } : {}) })
    .then(j => j.hits).catch(e => (onError(q, e), []))));
  hits.push(...sweeps.flat());

  // dedupe by uaid, then collapse re-registrations of the same agent (same name + description)
  const byUaid = new Map(hits.map(h => [h.uaid, normalize(h)]));
  const byIdentity = new Map();
  for (const a of byUaid.values()) {
    const key = `${a.registry}|${a.name.toLowerCase()}|${a.bio.toLowerCase().slice(0, 120)}`;
    const prev = byIdentity.get(key);
    if (!prev) byIdentity.set(key, { ...a, copies: 1, uaids: [a.uaid] });
    else {
      prev.copies++; prev.uaids.push(a.uaid);
      prev.inbound ??= a.inbound; prev.outbound ??= a.outbound; prev.endpoint ??= a.endpoint;
      if (a.registeredAt && (!prev.registeredAt || a.registeredAt > prev.registeredAt)) prev.registeredAt = a.registeredAt;
    }
  }
  return [...byIdentity.values()]
    .filter(a => keepDemo || !DEMO_NAME.test(a.name))
    .map(a => ({ ...a, ours: isOurs(a), prospect: isOurs(a) ? null : prospect(a) }));
}

// Our own agents and accounts (PWN lending-agents team), from the deployments file and .env.
const mainnetFile = new URL("../../deployments/hedera-mainnet.json", import.meta.url);
const DM = fs.existsSync(mainnetFile) ? JSON.parse(fs.readFileSync(mainnetFile)) : {};
const ourAgents = [D.lenderAgent, D.lenderAgentV1, D.autoLender, D.borrowerAgent, D.matchmakerAgent, DM.matchmakerAgent].filter(Boolean);
const ourUaids = ourAgents.map(a => a.uaid).filter(Boolean).map(u => u.split(";")[0]);
export const OUR_ACCOUNTS = new Set([...ourAgents.map(a => a.accountId), D.deployer,
  process.env.LENDER_AGENT_ACCOUNT_ID, process.env.MATCHMAKER_ACCOUNT_ID, process.env.BORROWER_AGENT_ACCOUNT_ID, process.env.DEPLOYER_ACCOUNT_ID].filter(Boolean));
export const OUR_TOPICS = new Set([D.offersTopic, ...ourAgents.flatMap(a => [a.inboundTopic, a.outboundTopic])].filter(Boolean));
// Same operator: both accounts are ours. Their payments, requests and conversations are internal, not evidence that
// anyone else uses the agent. (Other operators' agents we cannot group; see docs/agent-map.md.)
export const internal = (x, y) => [x, y].every(k => OUR_ACCOUNTS.has(String(k ?? "").split(":").at(-1)));
export function isOurs(a) {
  return a.uaids?.some(u => ourUaids.includes(u.split(";")[0])) || OUR_TOPICS.has(a.inbound) || OUR_TOPICS.has(a.outbound);
}

// ---- mirror node
// Messages after a consensus timestamp (ascending), or the last `initial` messages when afterTs is empty.
export async function topicMessagesAfter(network, topicId, afterTs, initial = 10) {
  const base = MIRROR[network] ?? MIRROR.testnet;
  const q = afterTs ? `timestamp=gt:${afterTs}&order=asc&limit=50` : `order=desc&limit=${initial}`;
  const r = await fetch(`${base}/api/v1/topics/${topicId}/messages?${q}`);
  if (!r.ok) return [];
  const msgs = (await r.json()).messages ?? [];
  return (afterTs ? msgs : msgs.reverse()).map(m => {
    const text = Buffer.from(m.message, "base64").toString("utf8");
    let body = null; try { body = JSON.parse(text); } catch {}
    return { seq: m.sequence_number, ts: m.consensus_timestamp, payer: m.payer_account_id, body, text };
  });
}

export const tsToIso = (ts) => new Date(Number(String(ts).split(".")[0]) * 1000).toISOString();

// Plain-text one-liner for a pwn.request / pwn.offer body.
export function describePwn(b) {
  if (b.type === "pwn.request") {
    const w = b.want ?? {};
    return `${w.credit?.amount} ${w.credit?.symbol} for ${w.collateral?.amount} ${w.collateral?.symbol}, max +${w.maxInterest}, ${w.durationSec}s`;
  }
  const t = b.terms ?? {}, days = t.durationSec >= 86400 ? `${+(t.durationSec / 86400).toFixed(1)} days` : `${t.durationSec}s`;
  // Elastic offer: a credit range with collateral priced per unit of credit.
  if (t.credit?.limit !== undefined)
    return `${t.credit.min}–${t.credit.limit} ${t.credit.symbol}, ${t.collateral?.perCredit} ${t.collateral?.symbol} per ${t.credit.symbol}, ${t.aprPercent}% APR, ${days}`;
  return `${t.credit?.amount} ${t.credit?.symbol} for ${t.collateral?.amount} ${t.collateral?.symbol}, ${t.aprPercent !== undefined ? `${t.aprPercent}% APR` : `+${t.fixedInterest}`}, ${days}`;
}
