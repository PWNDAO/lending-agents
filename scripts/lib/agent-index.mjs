// Agent map, step 1: one record per Hedera agent, joined from three read-only sources.
//   - HOL Registry Broker (registries hashgraph-online + hol): who is registered, what it says it offers, endpoint, x402 prices.
//   - HCS-10 crawl (lib/crawler.mjs): connection requests, answers, conversations, payments between agents.
//   - Mirror node: account age, last transaction, and the inbound topic's HIP-991 fee and submit key
//     (what a connection request would cost us, and whether we may send one at all).
// HTTP agents (MCP / A2A / x402) get one plain GET on their endpoint to see whether anything answers.
// Scoring lives in lib/agent-score.mjs, so a snapshot can be rescored without fetching again.
import { fetchAgents, classify, prospect, OUR_ACCOUNTS, DEMO_NAME } from "./market.mjs";
import { crawl, get, api } from "./crawler.mjs";

const HEDERA_REGISTRIES = new Set(["hashgraph-online", "hol"]);
const LOCAL = /^(https?:\/\/)?(localhost|127\.|0\.0\.0\.0|\[::1\]|example\.(com|org|net)|[^/:]+\.(local|localhost|test|invalid|example))(?=[/:]|$)/i;
const TUNNEL = /\.(loca\.lt|ngrok(-free)?\.(io|app|dev)|trycloudflare\.com|serveo\.net|localtunnel\.me)(?=[/:]|$)/i;

// "none" | "local" (cannot be reached from outside) | "tunnel" (temporary) | "public" | "invalid"
export function endpointKind(url) {
  if (!url) return "none";
  if (LOCAL.test(url)) return "local";
  let u; try { u = new URL(url); } catch { return "invalid"; }
  if (!/^https?:$/.test(u.protocol)) return "invalid";
  return TUNNEL.test(`${u.hostname}/`) ? "tunnel" : "public";
}

// The Hedera account, inbound topic and network a broker record names, if any.
export function hederaIdOf(b) {
  const s = [b.uaid, ...(b.uaids ?? [])].join(" ");
  const uid = s.match(/uid=(0\.0\.\d+)@(0\.0\.\d+)/);
  const nat = s.match(/hedera:(mainnet|testnet):(0\.0\.\d+)/);
  const net = nat?.[1] ?? (b.network === "mainnet" || b.network === "testnet" ? b.network : null);
  return { account: uid?.[2] ?? nat?.[2] ?? null, inbound: uid?.[1] ?? b.inbound ?? null, net };
}

// One GET, no body sent, short timeout. Any answer below 500 means something is listening
// (an MCP endpoint answers a plain GET with 405/406, an x402 one with 402), except 404 and 410.
export async function probe(url, timeoutMs = 6000) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json, text/event-stream;q=0.9, */*;q=0.5", "user-agent": "agent-map/1.0 (read-only directory check)" },
    });
    await r.body?.cancel().catch(() => {});
    // 404 / 410: the server is up but the agent is gone.
    return { status: r.status, ms: Date.now() - t0, ok: r.status < 500 && r.status !== 404 && r.status !== 410 };
  } catch (e) {
    const error = e.name === "TimeoutError" ? "timeout" : String(e.cause?.code ?? e.message).slice(0, 60);
    return { status: null, ms: Date.now() - t0, ok: false, error };
  }
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

// HIP-991 fixed fees on a topic: HBAR in HBAR, tokens listed apart.
export function topicFees(info) {
  const fees = info?.custom_fees?.fixed_fees ?? [];
  const hbar = fees.filter(f => !f.denominating_token_id).reduce((s, f) => s + Number(f.amount ?? 0), 0) / 1e8;
  const tokens = fees.filter(f => f.denominating_token_id).map(f => ({ token: f.denominating_token_id, amount: Number(f.amount ?? 0) }));
  return { hbar, tokens };
}

const tsIso = (ts) => (ts ? new Date(Number(String(ts).split(".")[0]) * 1000).toISOString() : null);

function record(b, c) {
  const id = b ? hederaIdOf(b) : {};
  const name = c?.name && c.name !== c.account ? c.name : b?.name ?? c?.account ?? "?";
  const bio = (b?.bio || c?.bio || "").replace(/\s+/g, " ").trim();
  const cls = b ?? { ...classify(`${name} ${bio}`) };
  const account = c?.account ?? id.account ?? null;
  const inbound = c?.inbound ?? id.inbound ?? null;
  const endpoint = b?.endpoint ?? null;
  return {
    id: c?.key ?? b.uaid,
    name, bio: bio.slice(0, 600),
    registry: b?.registry ?? "unregistered",
    uaid: b?.uaid ?? null, copies: b?.copies ?? 0,
    net: c?.net ?? id.net ?? null, account, inbound, outbound: c?.outbound ?? b?.outbound ?? null,
    channel: inbound ? "hcs-10" : endpoint ? "http" : "none",
    endpoint, endpointKind: endpointKind(endpoint), protocols: b?.protocols ?? [],
    x402: !!b?.x402, priceUsd: b?.priceUsd ?? null,
    offers: cls.offers ?? [], wants: cls.wants ?? [], wantsText: cls.wantsText ?? "",
    prospect: b?.prospect ?? prospect({ name, bio }),
    ours: !!(b?.ours || (account && OUR_ACCOUNTS.has(account))),
    demo: DEMO_NAME.test(name) || !!c?.test,
    registeredAt: b?.registeredAt ?? null,
    behaviour: c ? {
      sent: c.sent, received: c.received, answered: c.answered, answerSec: c.answerSec ?? null, waiting: c.waiting ?? 0,
      conversations: c.conversations, messagesSent: c.messagesSent,
      paidAgents: c.paidAgents, paidAgentsHbar: c.paidAgentsHbar, paidByAgents: c.paidByAgents,
      paidOthers: c.paidOthers, paidOthersHbar: c.paidOthersHbar, payees: c.payees,
      roles: c.roles, firstSeen: c.firstSeen, lastSeen: c.lastSeen,
    } : null,
    facts: { balanceHbar: c?.balance ?? null, created: c?.created ?? null, lastTx: null, inboundFeeHbar: null, inboundFeeTokens: [], inboundSubmitKey: null, inboundDeleted: null },
    probe: null,
  };
}

export async function buildIndex({ maxTopics = 600, probeEndpoints = true, log = () => {} } = {}) {
  const started = Date.now();
  const notes = [];
  log("broker: Hedera registries");
  const all = await fetchAgents({ keepDemo: true, onError: (q, e) => notes.push(`broker "${q}": ${e.message}`) });
  const broker = all.filter(b => HEDERA_REGISTRIES.has(b.registry));

  log(`crawl: ${broker.length} registered agents as seeds`);
  const snap = await crawl({ maxTopics, broker, log });
  notes.push(...snap.notes);

  // Join. Several broker entries can point at the same Hedera account (re-registrations): keep one record.
  const byId = new Map();
  for (const b of broker) {
    const h = hederaIdOf(b);
    const c = snap.agents.find(a => (h.account && a.account === h.account && (!h.net || a.net === h.net)) || (h.inbound && a.inbound === h.inbound)) ?? null;
    const r = record(b, c);
    const prev = byId.get(r.id);
    if (prev) { prev.copies += r.copies || 1; continue; }
    byId.set(r.id, r);
  }
  for (const c of snap.agents) if (!byId.has(c.key)) byId.set(c.key, record(null, c));
  const agents = [...byId.values()];

  // Who paid whom, so matching can tell what a buyer has bought before.
  const paidTo = new Map();
  for (const p of snap.payments) { if (!paidTo.has(p.from)) paidTo.set(p.from, new Set()); paidTo.get(p.from).add(p.to); }
  for (const a of agents) if (a.behaviour) a.behaviour.paidAgentIds = [...(paidTo.get(a.id) ?? [])];

  // Mirror facts for agents with a Hedera account.
  const onLedger = agents.filter(a => a.account && a.net);
  log(`mirror: ${onLedger.length} accounts`);
  await pool(onLedger, 6, async (a) => {
    const [tx, topic, acct] = await Promise.all([
      get(`${api(a.net)}/transactions?account.id=${a.account}&limit=1&order=desc`),
      a.inbound ? get(`${api(a.net)}/topics/${a.inbound}`) : null,
      a.facts.created == null ? get(`${api(a.net)}/accounts/${a.account}`) : null,
    ]);
    a.facts.lastTx = tsIso(tx?.transactions?.[0]?.consensus_timestamp);
    if (acct) { a.facts.created = tsIso(acct.created_timestamp); a.facts.balanceHbar ??= (acct.balance?.balance ?? 0) / 1e8; }
    if (topic) {
      const f = topicFees(topic);
      a.facts.inboundFeeHbar = f.hbar; a.facts.inboundFeeTokens = f.tokens;
      a.facts.inboundSubmitKey = !!topic.submit_key; a.facts.inboundDeleted = !!topic.deleted;
    }
  });

  if (probeEndpoints) {
    const reachable = agents.filter(a => a.endpoint && (a.endpointKind === "public" || a.endpointKind === "tunnel"));
    log(`probe: ${reachable.length} endpoints`);
    await pool(reachable, 8, async (a) => { a.probe = await probe(a.endpoint); });
  }

  return {
    generatedAt: new Date().toISOString(),
    durationSec: Math.round((Date.now() - started) / 1000),
    sources: { brokerEntries: broker.length, crawl: snap.summary, probed: probeEndpoints },
    notes,
    agents,
    pairs: snap.pairs,
  };
}
