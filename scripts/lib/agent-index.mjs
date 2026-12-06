// Agent map, step 1: one record per Hedera agent, joined from three read-only sources.
//   - HOL Registry Broker (registries hashgraph-online + hol): who is registered, what it says it offers, endpoint, x402 prices.
//   - HCS-10 crawl (lib/crawler.mjs): connection requests, answers, conversations, payments between agents.
//   - Mirror node: account age, last transaction, and the inbound topic's HIP-991 fee and submit key
//     (what a connection request would cost us, and whether we may send one at all).
// HTTP agents (MCP / A2A / x402) get one plain GET on their endpoint to see whether anything answers.
// Scoring lives in lib/agent-score.mjs, so a snapshot can be rescored without fetching again.
import { fetchAgents, classify, prospect, OUR_ACCOUNTS, DEMO_NAME } from "./market.mjs";
import { auditSeller } from "./x402-audit.mjs";
import { fetchBazaar, sellersFrom, sellerName } from "./bazaar.mjs";
import { fetchErc8004, fetchReputation, fetchValidation, registryEntries, REGISTRIES as ERC8004 } from "./erc8004.mjs";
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
// An MCP endpoint (streamable HTTP) is asked the way an MCP client starts: POST initialize. A GET there opens the
// server's event stream, which may send nothing for minutes, so a GET probe would read a live server as dead.
const MCP_INIT = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agent-map", version: "1.0" } } });
export const isMcp = (a) => (a.protocols ?? []).some(p => /mcp/i.test(p)) || /\/mcp\/?$/.test(a.endpoint ?? "");

// One retry with twice the time when nothing answers: an idle machine on Fly, Render or Railway may be cold-starting.
export async function probe(url, timeoutMs = 6000, opts = {}) {
  const r = await probeOnce(url, timeoutMs, opts);
  return r.status === null ? probeOnce(url, timeoutMs * 2, opts) : r;
}

async function probeOnce(url, timeoutMs, { mcp = false } = {}) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
      ...(mcp && { method: "POST", body: MCP_INIT }),
      headers: { accept: "application/json, text/event-stream;q=0.9, */*;q=0.5", "user-agent": "agent-map/1.0 (read-only directory check)",
        ...(mcp && { "content-type": "application/json", accept: "application/json, text/event-stream" }) },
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
  // The on-chain HCS-11 profile (read by the crawl) is the agent's own latest word; the broker copy can lag, and some
  // listings cannot be updated at all (the broker stored our testnet matchmaker as hedera:mainnet and refuses edits).
  const bio = (c?.bio || b?.bio || "").replace(/\s+/g, " ").trim();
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
      paidAgents: c.paidAgents, paidAgentsHbar: c.paidAgentsHbar, paidByAgents: c.paidByAgents, payeeAgents: c.payeeAgents, payerAgents: c.payerAgents,
      paidOthers: c.paidOthers, paidOthersHbar: c.paidOthersHbar, payees: c.payees,
      roles: c.roles, firstSeen: c.firstSeen, lastSeen: c.lastSeen,
    } : null,
    facts: { balanceHbar: c?.balance ?? null, created: c?.created ?? null, lastTx: null, inboundFeeHbar: null, inboundFeeTokens: [], inboundSubmitKey: null, inboundDeleted: null },
    probe: null,
  };
}

export async function buildIndex({ maxTopics = 600, probeEndpoints = true, auditSellers = true, bazaar = true, erc8004 = true, log = () => {} } = {}) {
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

  // x402 sellers from the facilitators' Bazaar: many sell to agents without being in any registry.
  let bazaarListings = 0;
  if (bazaar) {
    const listings = [];
    for (const net of ["testnet", "mainnet"]) {
      try { listings.push(...await fetchBazaar(net)); } catch (e) { notes.push(`bazaar ${net}: ${e.message}`); }
    }
    bazaarListings = listings.length;
    const sellers = sellersFrom(listings);
    log(`bazaar: ${listings.length} listings, ${sellers.length} sellers`);
    for (const s of sellers) {
      const urls = new Set(s.listings.map(l => l.resource));
      const known = agents.find(a => (a.account === s.payTo && a.net === s.net) || (a.endpoint && urls.has(a.endpoint)));
      if (known) {
        // Append: one agent can be paid on several accounts (testnet and mainnet, or a redeploy on the same URL).
        Object.assign(known, { x402: true, listings: [...(known.listings ?? []), ...s.listings],
          bazaarFindings: [...(known.bazaarFindings ?? []), ...s.findings], priceUsd: known.priceUsd ?? s.priceUsd });
        if (!known.endpoint && s.endpoint) Object.assign(known, { endpoint: s.endpoint, endpointKind: endpointKind(s.endpoint), channel: known.inbound ? "hcs-10" : "http" });
        continue;
      }
      agents.push(sellerRecord(s));
    }
  }

  // Agents in the ERC-8004 Identity Registry on Hedera's EVM (lib/erc8004.mjs). One already known by account, UAID or
  // endpoint gets its ERC-8004 identity added; the rest join the map with the registry as their source.
  let erc8004Agents = 0;
  if (erc8004) {
    for (const net of Object.keys(ERC8004)) {
      let list = [];
      try { list = await fetchErc8004(net, { log }); } catch (e) { notes.push(`erc-8004 ${net}: ${e.message}`); }
      erc8004Agents += list.length;
      // Feedback from the Reputation Registry, by agent id; owners of every token decide which clients are agents.
      // Validators' answers from the Validation Registry, likewise by agent id.
      let reputation = new Map(), validation = new Map(), owners = new Map();
      try {
        owners = new Map((await registryEntries(net)).map(e => [e.agentId, e.owner]));
        reputation = await fetchReputation(net, owners);
        log(`erc-8004 ${net}: feedback for ${reputation.size} agents`);
      } catch (e) { notes.push(`erc-8004 reputation ${net}: ${e.message}`); }
      try {
        validation = await fetchValidation(net, owners);
        log(`erc-8004 ${net}: validations for ${validation.size} agents`);
      } catch (e) { notes.push(`erc-8004 validation ${net}: ${e.message}`); }
      for (const x of list) {
        const identity = { agentId: x.agentId, owner: x.owner, registry: `eip155:${net === "mainnet" ? 295 : 296}:${ERC8004[net]}`,
          ...(reputation.has(x.agentId) && { reputation: reputation.get(x.agentId) }),
          ...(validation.has(x.agentId) && { validation: validation.get(x.agentId) }) };
        // Same account, UAID or endpoint; else the one live agent with the same name on the same network, which is
        // how a service listed in HOL or the Bazaar under another account usually shows up here.
        const sameName = agents.filter(a => !a.demo && a.net === net && a.name.toLowerCase() === x.name.toLowerCase());
        const known = agents.find(a => (x.account && a.account === x.account && a.net === net) || (x.uaid && a.uaid === x.uaid)
          || (x.endpoint && a.endpoint === x.endpoint)) ?? (sameName.length === 1 && !x.filler ? sameName[0] : null);
        if (known) {
          known.erc8004 ??= identity;
          if (!known.bio && x.bio) known.bio = x.bio;
          if (!known.endpoint && x.endpoint) Object.assign(known, { endpoint: x.endpoint, endpointKind: endpointKind(x.endpoint), channel: known.inbound ? "hcs-10" : "http" });
          continue;
        }
        agents.push(erc8004Record(x, identity));
      }
    }
  }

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
    // Bazaar sellers are called the way their listing says (method and example input), and that call is their probe:
    // a GET on a POST-only seller would read as a dead endpoint.
    const listed = reachable.filter(a => a.listings?.some(l => l.resource === a.endpoint));
    log(`probe: ${reachable.length} endpoints (${listed.length} as listed in the Bazaar)`);
    await pool(reachable.filter(a => !listed.includes(a)), 8, async (a) => { a.probe = await probe(a.endpoint, 6000, { mcp: isMcp(a) }); });
    await pool(listed, 4, async (a) => {
      const l = a.listings.find(x => x.resource === a.endpoint);
      const r = await auditSeller(listedCall(l)).catch(() => null);
      a.probe = r?.status != null ? { status: r.status, ms: null, ok: r.status < 500 && r.status !== 404 && r.status !== 410 } : { status: null, ms: null, ok: false, error: "no answer" };
      if (auditSellers && r) a.audit = { method: r.method, findings: mergeFindings(a.bazaarFindings, r.findings) };
    });
    // x402 sellers: what they could fix, from the unpaid 402 (lib/x402-audit.mjs). A POST-only seller answers the GET
    // probe with 404 or 405, and so does an MCP server; the audit is kept only when it reached a 402.
    if (auditSellers) {
      const sellers = reachable.filter(a => !listed.includes(a) && [402, 404, 405].includes(a.probe?.status));
      log(`audit: ${sellers.length} possible x402 sellers`);
      await pool(sellers, 4, async (a) => {
        const r = await auditSeller({ url: a.endpoint }).catch(() => null);
        if (r?.status === 402) a.audit = { method: r.method, findings: mergeFindings(a.bazaarFindings, r.findings) };
      });
    }
  }
  // A listing with no public URL still has something to fix.
  for (const a of agents) if (auditSellers && a.bazaarFindings?.length && !a.audit) a.audit = { method: null, findings: a.bazaarFindings };

  return {
    generatedAt: new Date().toISOString(),
    durationSec: Math.round((Date.now() - started) / 1000),
    sources: { brokerEntries: broker.length, crawl: snap.summary, probed: probeEndpoints, bazaarListings, erc8004Agents },
    notes,
    agents,
    pairs: snap.pairs,
  };
}

// A Bazaar listing as auditSeller input: its method, with the example as query string (GET) or JSON body.
export function listedCall(l) {
  const method = l.method ?? (l.example === undefined ? "GET" : "POST");
  if (method === "GET" && l.example && typeof l.example === "object") {
    const u = new URL(l.resource);
    for (const [k, v] of Object.entries(l.example)) u.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v));
    return { url: u.toString(), method };
  }
  return { url: l.resource, method, body: method === "GET" ? undefined : l.example };
}

// An agent known only from the ERC-8004 registry: its token is its identity, and its Hedera account (named in its file,
// or the owner's) may be missing. Tests and filler (lib/erc8004.mjs fillerReason) are kept as demo.
function erc8004Record(x, identity) {
  const cls = classify(`${x.name} ${x.bio}`);
  return {
    id: `erc8004:${x.net}:${x.agentId}`, name: x.name, bio: x.bio, registry: "erc-8004", uaid: x.uaid, copies: x.copies ?? 1,
    net: x.net, account: x.account, inbound: x.inbound, outbound: null,
    channel: x.inbound ? "hcs-10" : x.endpoint ? "http" : "none", endpoint: x.endpoint, endpointKind: endpointKind(x.endpoint),
    protocols: x.services, x402: x.x402, priceUsd: null,
    offers: cls.offers ?? [], wants: cls.wants ?? [], wantsText: cls.wantsText ?? "",
    prospect: prospect({ name: x.name, bio: x.bio }), ours: !!(x.account && OUR_ACCOUNTS.has(x.account)),
    demo: DEMO_NAME.test(x.name) || !!x.filler, demoWhy: x.filler ?? undefined, registeredAt: x.registeredAt, behaviour: null,
    facts: { balanceHbar: null, created: null, lastTx: null, inboundFeeHbar: null, inboundFeeTokens: [], inboundSubmitKey: null, inboundDeleted: null },
    probe: null, erc8004: identity,
  };
}

// An agent known only from the Bazaar: the payTo account is its identity.
function sellerRecord(s) {
  const name = sellerName(s);
  const bio = [...new Set(s.listings.map(l => l.description).filter(Boolean))].join(" ").slice(0, 600);
  const cls = classify(`${name} ${bio}`);
  const endpoint = s.endpoint ?? s.listings[0].resource;
  return {
    id: `x402:${s.net}:${s.payTo}`, name, bio, registry: "x402-bazaar", uaid: null, copies: 0,
    net: s.net, account: s.payTo, inbound: null, outbound: null,
    channel: "http", endpoint, endpointKind: endpointKind(endpoint), protocols: ["x402"],
    x402: true, priceUsd: s.priceUsd,
    offers: cls.offers ?? [], wants: cls.wants ?? [], wantsText: cls.wantsText ?? "",
    prospect: prospect({ name, bio }), ours: OUR_ACCOUNTS.has(s.payTo), demo: DEMO_NAME.test(name),
    registeredAt: null, behaviour: null,
    facts: { balanceHbar: null, created: null, lastTx: null, inboundFeeHbar: null, inboundFeeTokens: [], inboundSubmitKey: null, inboundDeleted: null },
    probe: null, listings: s.listings, bazaarFindings: s.findings,
  };
}

// Bazaar and audit findings in one list, most severe first, one per kind.
function mergeFindings(...lists) {
  const rank = { high: 0, medium: 1, low: 2 }, seen = new Set();
  return lists.flat().filter(Boolean).sort((a, b) => rank[a.severity] - rank[b.severity]).filter(f => !seen.has(f.id) && seen.add(f.id));
}
