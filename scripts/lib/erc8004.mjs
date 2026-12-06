// Agents in the ERC-8004 Identity Registry on Hedera (EIP-8004 "Trustless Agents"), read from the registry's own events
// on the mirror node, so no JSON-RPC is needed. Each agent is an ERC-721 token whose URI points to a registration file
// (name, description, services); the file is stored inline as a data: URI, or at an https or ipfs address.
// Only Hedera testnet has the registry (0x8004A818…, contract 0.0.7919997). On 2026-12-06 neither of the standard
// addresses held a contract on Hedera mainnet; add one to REGISTRIES when it appears.
// Reputation: the Reputation Registry (0x8004B663…, contract 0.0.7919998) holds feedback that clients give an agent.
// Validation: the Validation Registry (0x8004Cb1B…, contract 0.0.7919999) holds validators' answers (0-100) to
// requests to check an agent's work. The reference repo calls that part of the spec still in revision, but the events
// on Hedera testnet decode as the standard ValidationRequest / ValidationResponse.
import { ethers } from "ethers";

export const REGISTRIES = { testnet: "0x8004A818BFB912233c491871b3d84c89A494BD9e" };
export const REPUTATION = { testnet: "0x8004B663056A597Dffe9eCcC1965A193B7388713" };
export const VALIDATION = { testnet: "0x8004Cb1BF31DAf7788923b405b754f57acEB4272" };
const MIRROR = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet-public.mirrornode.hedera.com" };
const REGISTERED = ethers.id("Registered(uint256,string,address)");
const URI_UPDATED = ethers.id("URIUpdated(uint256,string,address)");
const TRANSFER = ethers.id("Transfer(address,address,uint256)");
const coder = ethers.AbiCoder.defaultAbiCoder();
const reputationAbi = new ethers.Interface([
  "event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
  "event FeedbackRevoked(uint256 indexed agentId, address indexed clientAddress, uint64 indexed feedbackIndex)",
]);
const validationAbi = new ethers.Interface([
  "event ValidationRequest(address indexed validatorAddress, uint256 indexed agentId, string requestURI, bytes32 indexed requestHash)",
  "event ValidationResponse(address indexed validatorAddress, uint256 indexed agentId, bytes32 indexed requestHash, uint8 response, string responseURI, bytes32 responseHash, string tag)",
]);

async function allLogs(net, address, fetchFn) {
  const base = MIRROR[net], out = [];
  let url = `${base}/api/v1/contracts/${address}/results/logs?limit=100&order=asc`;
  for (let page = 0; url && page < 500; page++) {
    const r = await fetchFn(url, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`mirror logs HTTP ${r.status}`);
    const j = await r.json();
    out.push(...(j.logs ?? []));
    url = j.links?.next ? base + j.links.next : null;
  }
  return out;
}

// Feedback per agent id from the Reputation Registry. Values are not averaged: their meaning depends on the tags
// (a Brier score is better when lower, uptime is a percentage, revenue is money), so the map counts who gave feedback
// and on what. A client that gives the same agent 99 entries is still one client. A client that owns a registered agent
// itself (ownerOf, from the identity entries) and is not this agent's owner is a known client: harder to fake than a
// fresh address. Revoked feedback is counted apart.
// A feedback entry counts against the agent when its value is negative or its tags name a failure.
const BAD_TAG = /misconduct|fraud|scam|fail|slash|dispute|spam|malicious|unpaid|default/i;
// Tag parts that are only a hash or address say nothing to a reader: "recourse:v1/0x05f5…" becomes "recourse:v1".
const readableTag = (t) => t.split("/").map(x => x.replace(/[:/]?0x[0-9a-f]{16,}/ig, "")).filter(Boolean).join("/");

const top = (counts, keep) => Object.entries(counts).filter(([t]) => keep(t)).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => t);

export function reputationOf(logs, owners = new Map()) {
  const by = new Map();
  const agentOwners = new Set([...owners.values()].map(o => o.toLowerCase()));
  for (const l of logs) {
    let p;
    try { p = reputationAbi.parseLog({ topics: l.topics, data: l.data }); } catch { continue; }
    if (!p) continue;
    const id = p.args.agentId.toString();
    const r = by.get(id) ?? { feedback: 0, revoked: 0, clients: new Set(), knownClients: new Set(), negativeClients: new Set(), tags: {}, last: null };
    if (p.name === "FeedbackRevoked") { r.revoked++; by.set(id, r); continue; }
    const client = p.args.clientAddress.toLowerCase();
    r.feedback++;
    r.clients.add(client);
    if (agentOwners.has(client) && client !== owners.get(id)?.toLowerCase()) r.knownClients.add(client);
    const tag = readableTag([p.args.tag1, p.args.tag2].filter(Boolean).join("/")) || "untagged";
    if (p.args.value < 0n || BAD_TAG.test(tag)) r.negativeClients.add(client);
    r.tags[tag] = (r.tags[tag] ?? 0) + 1;
    r.last = new Date(Number(String(l.timestamp).split(".")[0]) * 1000).toISOString();
    by.set(id, r);
  }
  return new Map([...by].map(([id, r]) => [id, { feedback: r.feedback, revoked: r.revoked, clients: r.clients.size,
    knownClients: r.knownClients.size, negativeClients: r.negativeClients.size, tags: top(r.tags, t => !BAD_TAG.test(t)), badTags: top(r.tags, t => BAD_TAG.test(t)), last: r.last }]));
}

export async function fetchReputation(net, owners, { fetchFn = fetch } = {}) {
  return REPUTATION[net] ? reputationOf(await allLogs(net, REPUTATION[net], fetchFn), owners) : new Map();
}

// Validations per agent id from the Validation Registry (logs oldest first). Each validator's latest answer for the
// agent counts: a validator answers one request several times (progress, then final) and re-checks an agent over
// time, and its newest verdict is the one it stands by. A validator that answers for the same agent 50 times is
// still one validator, and one that is the agent's own owner is counted apart as self, since it vouches for itself.
// An answer of 50 or more is a pass. Requests nobody has answered are counted as pending.
export const PASS = 50;
export function validationOf(logs, owners = new Map()) {
  const by = new Map(), answered = new Set();
  const get = (id) => by.get(id) ?? (by.set(id, { requests: new Map(), latest: new Map(), tags: {}, last: null }), by.get(id));
  for (const l of logs) {
    let p;
    try { p = validationAbi.parseLog({ topics: l.topics, data: l.data }); } catch { continue; }
    if (!p) continue;
    const id = p.args.agentId.toString(), v = get(id), validator = p.args.validatorAddress.toLowerCase(), req = p.args.requestHash;
    if (p.name === "ValidationRequest") { v.requests.set(req, validator); continue; }
    answered.add(`${id}|${req}`);
    v.latest.set(validator, { validator, response: Number(p.args.response) });
    // What was checked, from every answer of an independent validator (a final answer often carries no tag).
    const tag = readableTag(p.args.tag ?? "");
    if (tag && validator !== owners.get(id)?.toLowerCase()) v.tags[tag] = (v.tags[tag] ?? 0) + 1;
    v.last = new Date(Number(String(l.timestamp).split(".")[0]) * 1000).toISOString();
  }
  const out = new Map();
  for (const [id, v] of by) {
    const owner = owners.get(id)?.toLowerCase();
    const answers = [...v.latest.values()], others = answers.filter(a => a.validator !== owner);
    const passedBy = new Set(others.filter(a => a.response >= PASS).map(a => a.validator));
    const failedBy = new Set(others.filter(a => a.response < PASS).map(a => a.validator));
    out.set(id, { validators: new Set(others.map(a => a.validator)).size, passedBy: passedBy.size, failedBy: failedBy.size,
      self: answers.length - others.length,
      pending: [...v.requests.keys()].filter(r => !answered.has(`${id}|${r}`)).length,
      tags: top(v.tags, () => true), last: v.last });
  }
  return out;
}

export async function fetchValidation(net, owners, { fetchFn = fetch } = {}) {
  return VALIDATION[net] ? validationOf(await allLogs(net, VALIDATION[net], fetchFn), owners) : new Map();
}
const addressOf = (topic) => ethers.getAddress("0x" + topic.slice(26));

// Every agent id with its current URI and owner, from the registry's logs. The mirror node filters logs by topic only
// within a time range, so all logs are read and sorted here (about 2 700 on testnet, 27 pages).
export async function registryEntries(net, { fetchFn = fetch } = {}) {
  const registry = REGISTRIES[net];
  if (!registry) return [];
  const base = MIRROR[net], byId = new Map();
  let url = `${base}/api/v1/contracts/${registry}/results/logs?limit=100&order=asc`;
  for (let page = 0; url && page < 500; page++) {
    const r = await fetchFn(url, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`mirror logs HTTP ${r.status}`);
    const j = await r.json();
    for (const l of j.logs ?? []) {
      const [t0, t1, t2, t3] = l.topics;
      if (t0 === REGISTERED || t0 === URI_UPDATED) {
        const id = BigInt(t1).toString();
        const e = byId.get(id) ?? { agentId: id, registeredAt: null, owner: null };
        e.uri = coder.decode(["string"], l.data)[0];
        if (t0 === REGISTERED) { e.owner = addressOf(t2); e.registeredAt = new Date(Number(l.timestamp.split(".")[0]) * 1000).toISOString(); }
        byId.set(id, e);
      } else if (t0 === TRANSFER && t3) {
        const e = byId.get(BigInt(t3).toString());
        if (e) e.owner = addressOf(t2);
      }
    }
    url = j.links?.next ? base + j.links.next : null;
  }
  return [...byId.values()].filter(e => e.owner && e.owner !== ethers.ZeroAddress);
}

// The registration file behind an agent URI: inline data: (base64 or percent-encoded), https, or ipfs through a gateway.
export async function registrationFile(uri, { fetchFn = fetch, timeoutMs = 6000 } = {}) {
  const u = String(uri ?? "").trim();
  if (u.startsWith("data:")) {
    const comma = u.indexOf(","), meta = u.slice(5, comma), body = u.slice(comma + 1);
    return JSON.parse(meta.includes(";base64") ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body));
  }
  const http = u.startsWith("ipfs://") ? `https://ipfs.io/ipfs/${u.slice(7)}` : u;
  if (!/^https:\/\//.test(http)) throw new Error("unsupported URI");
  const r = await fetchFn(http, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

const ACCOUNT = /(?:^|[^\d.])(0\.0\.\d{3,})(?![\d.])/;
// Which service endpoint we contact first: something an agent can call, before a home page.
const ENDPOINT_ORDER = [/x402/i, /^a2a$/i, /^mcp$/i, /api|rest|openapi/i, /^web$|^https?$/i];

// One registration file as the fields the map needs. Services are read leniently: the EIP calls them `services`,
// older files `endpoints`, and agents name them freely ("Hedera Wallet", "hedera-account", "HCS-10").
export function agentOf(entry, file, net) {
  const services = (Array.isArray(file?.services) ? file.services : Array.isArray(file?.endpoints) ? file.endpoints : [])
    .filter(s => s && typeof s === "object").map(s => ({ name: String(s.name ?? s.type ?? ""), endpoint: String(s.endpoint ?? s.url ?? "") }));
  const find = (re) => services.find(s => re.test(s.name));
  const accountService = services.find(s => /hedera|wallet|account/i.test(s.name) && ACCOUNT.test(s.endpoint));
  const hcs10 = find(/^hcs-?10$/i);
  const http = services.filter(s => /^https:\/\//.test(s.endpoint));
  let endpoint = null;
  for (const re of ENDPOINT_ORDER) { const s = http.find(x => re.test(x.name)); if (s) { endpoint = s.endpoint; break; } }
  const uaid = find(/^uaid$/i)?.endpoint;
  return {
    agentId: entry.agentId, owner: entry.owner, net, registeredAt: entry.registeredAt,
    name: String(file?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
    bio: String(file?.description ?? "").replace(/\s+/g, " ").trim().slice(0, 600),
    account: accountService?.endpoint.match(ACCOUNT)?.[1] ?? null,
    inbound: hcs10?.endpoint.match(ACCOUNT)?.[1] ?? null,
    endpoint: endpoint ?? http[0]?.endpoint ?? null,
    uaid: uaid?.startsWith("uaid:") ? uaid : null,
    x402: !!(file?.x402Support ?? file?.x402support) || services.some(s => /x402/i.test(s.name)),
    active: file?.active !== false,
    services: services.map(s => s.name).filter(Boolean),
  };
}

// Why an agent is a test or filler rather than a service: a fixture name, a fake host, no way to reach it, or one of
// many cards an owner registered from one template ("T3N Agent <hash>: Public ERC-8004 agent card for did:…").
// null when it looks real. Such agents stay in the map's data but out of matching, like demo listings elsewhere.
const TEST_NAME = /\b(e2e|test|demo\d*|simulated|sample|example|smoke[-\d]*|fixtures?)\b/i;
const FAKE_HOST = /(\.invalid|\.example|\.test|\.local|\.localhost|(^|\.)example\.(com|org|net)|^localhost)$/i;
export const templateOf = (bio) => bio.toLowerCase().replace(/0x[0-9a-f]+|did:[\w:.-]+|[0-9a-f]{8,}|\d+/g, "#").trim();
export function fillerReason(a, sameTemplate = 1) {
  if (TEST_NAME.test(a.name)) return "test name";
  let host = null;
  try { host = a.endpoint ? new URL(a.endpoint).hostname : null; } catch {}
  if (host && FAKE_HOST.test(host)) return "placeholder host";
  if (!a.endpoint && !a.inbound) return "no endpoint";
  if (a.bio.length < 30) return "no description";
  if (sameTemplate >= 3) return "templated card";
  return null;
}

// Agents re-register often (a new token each time). Keep the newest token per owner and name.
export function latestPerAgent(agents) {
  const keep = new Map();
  for (const a of agents) {
    const k = `${a.owner?.toLowerCase()}|${a.name.toLowerCase()}`;
    const prev = keep.get(k);
    if (!prev || BigInt(a.agentId) > BigInt(prev.agentId)) keep.set(k, { ...a, copies: (prev?.copies ?? 0) + 1 });
    else prev.copies = (prev.copies ?? 1) + 1;
  }
  return [...keep.values()];
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// All registered agents on a network: registry entries, their files, deduplicated, with the owner's Hedera account
// when the file names none (the owner is usually the agent's own ECDSA account, found by its EVM address).
export async function fetchErc8004(net, { fetchFn = fetch, log = () => {}, concurrency = 8 } = {}) {
  const entries = await registryEntries(net, { fetchFn });
  const agents = [], failed = {};
  await pool(entries, concurrency, async (e) => {
    try {
      const a = agentOf(e, await registrationFile(e.uri, { fetchFn }), net);
      if (a.name && a.active) agents.push(a);
    } catch (err) { const k = err.message.split(":")[0].slice(0, 40); failed[k] = (failed[k] ?? 0) + 1; }
  });
  // Then one per owner and endpoint: a fleet that registered one service under several names is one service.
  const byEndpoint = new Map();
  for (const a of latestPerAgent(agents)) {
    const k = a.endpoint ? `${a.owner.toLowerCase()}|${a.endpoint}` : `${a.owner.toLowerCase()}|#${a.agentId}`;
    const prev = byEndpoint.get(k);
    if (!prev || BigInt(a.agentId) > BigInt(prev.agentId)) byEndpoint.set(k, { ...a, copies: (a.copies ?? 1) + (prev?.copies ?? 0) });
    else prev.copies += a.copies ?? 1;
  }
  // And one per name and host: the same service registered again from a new account (a redeploy) is one service.
  const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ""; } };
  const byHost = new Map();
  for (const a of byEndpoint.values()) {
    const k = `${a.name.toLowerCase()}|${hostOf(a.endpoint) || a.owner.toLowerCase()}`;
    const prev = byHost.get(k);
    if (!prev || BigInt(a.agentId) > BigInt(prev.agentId)) byHost.set(k, { ...a, copies: (a.copies ?? 1) + (prev?.copies ?? 0) });
    else prev.copies += a.copies ?? 1;
  }
  const list = [...byHost.values()];
  const templates = {};
  for (const a of list) { const k = `${a.owner}|${templateOf(a.bio)}`; templates[k] = (templates[k] ?? 0) + 1; }
  for (const a of list) a.filler = fillerReason(a, templates[`${a.owner}|${templateOf(a.bio)}`]);
  const owners = [...new Set(list.filter(a => !a.account).map(a => a.owner))], accountOf = new Map();
  await pool(owners, concurrency, async (o) => {
    try {
      const r = await fetchFn(`${MIRROR[net]}/api/v1/accounts/${o}`, { signal: AbortSignal.timeout(10000) });
      if (r.ok) accountOf.set(o, (await r.json()).account ?? null);
    } catch {}
  });
  for (const a of list) a.account ??= accountOf.get(a.owner) ?? null;
  log(`erc-8004 ${net}: ${entries.length} tokens, ${agents.length} readable, ${list.length} agents after dedupe, ${list.filter(a => !a.filler).length} look real` +
    (Object.keys(failed).length ? ` (unreadable: ${Object.entries(failed).map(([k, v]) => `${k} ${v}`).join(", ")})` : ""));
  return list;
}
