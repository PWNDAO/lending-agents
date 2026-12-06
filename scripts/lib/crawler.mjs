// Read-only crawler of the Hedera HCS-10 agent network: who talks to whom, what they say, who pays whom.
// Used by scripts/crawl-agents.mjs (CLI) and scripts/market-ui.mjs (Behaviour tab).
//
// Pipeline:  HOL Registry Broker + known topics (seeds)
//         -> accounts -> HCS-11 profile (account memo "hcs-11:hcs://1/<topic>", an HCS-1 file)
//         -> inbound / outbound topics -> connection_request / connection_created
//         -> connection topics -> conversation messages
//         -> account transactions -> HBAR / token payments between agents
// Every new account found in a message or a payment is resolved the same way (snowball), on the same network
// as the topic it was found on: the same account id means different entities on mainnet and testnet.
// Everything is read from public mirror nodes; HCS topics restrict writes (submit key), never reads.
import zlib from "zlib";
import { D, MIRROR, fetchAgents, OUR_ACCOUNTS, internal } from "./market.mjs";

const NETS = ["mainnet", "testnet"];
export const api = (net) => `${MIRROR[net]}/api/v1`;

// ---- small fetch helpers with a concurrency cap (public mirror nodes rate-limit)
let active = 0; const waiters = [];
async function slot(fn) {
  while (active >= 6) await new Promise(r => waiters.push(r));
  active++;
  try { return await fn(); } finally { active--; waiters.shift()?.(); }
}
export async function get(url, tries = 3) {
  return slot(async () => {
    for (let i = 0; i < tries; i++) {
      const r = await fetch(url).catch(() => null);
      if (r?.ok) return r.json();
      if (r && r.status !== 429 && r.status < 500) return null;
      await new Promise(res => setTimeout(res, 800 * (i + 1)));
    }
    return null;
  });
}
const decode = (m) => { const text = Buffer.from(m.message, "base64").toString("utf8"); let body = null; try { body = JSON.parse(text); } catch {} return { seq: m.sequence_number, ts: m.consensus_timestamp, payer: m.payer_account_id, text, body }; };
async function topicMessages(net, topic, max = 1000) {
  const out = [];
  for (let url = `${api(net)}/topics/${topic}/messages?limit=100&order=asc`; url && out.length < max;) {
    const j = await get(url);
    if (!j) break;
    out.push(...j.messages.map(decode));
    url = j.links?.next ? MIRROR[net] + j.links.next : null;
  }
  return out;
}
const isoOf = (ts) => new Date(Number(String(ts).split(".")[0]) * 1000).toISOString();
const splitOp = (op) => { const m = String(op ?? "").match(/(0\.0\.\d+)@(0\.0\.\d+)/); return m ? { topic: m[1], account: m[2] } : null; };

// HCS-1 file: topic memo "<sha256>:<codec>:base64", messages {o, c}, data starts with "data:<mime>;base64,".
async function readHcs1(net, topic) {
  const [info, msgs] = await Promise.all([get(`${api(net)}/topics/${topic}`), topicMessages(net, topic, 200)]);
  const data = msgs.filter(m => m.body && "c" in m.body).sort((a, b) => a.body.o - b.body.o).map(m => m.body.c).join("");
  if (!data) return null;
  const b64 = data.includes(",") ? data.slice(data.indexOf(",") + 1) : data;
  const raw = Buffer.from(b64, "base64");
  const codec = String(info?.memo ?? "").split(":")[1];
  const tries = codec === "brotli" ? ["brotliDecompressSync"] : codec === "zstd" ? ["zstdDecompressSync"] : codec === "gzip" ? ["gunzipSync"] : [];
  for (const f of [...tries, "brotliDecompressSync", "zstdDecompressSync", "gunzipSync", "inflateSync"]) {
    try { return JSON.parse(zlib[f](raw).toString("utf8")); } catch {}
  }
  try { return JSON.parse(raw.toString("utf8")); } catch { return null; }
}

// ---- conversation text heuristics
const TEXT_TAGS = {
  price: /\b(price|pricing|cost|fee|quote|usd|usdc|hbar|tinybar|\$\s?\d|per (call|request|query|month)|discount|cheaper|rate)\b/i,
  counteroffer: /\b(counter[- ]?offer|instead|how about|can you do|would you accept|best (price|offer)|lower|meet (in the )?middle|deal)\b/i,
  buy: /\b(buy|purchase|order|subscribe|hire|i need|we need|looking for|request(ing)? a quote|want to (use|get|buy))\b/i,
  payment: /\b(paid|payment received|payment sent|pay you|transfer(red)?|transaction id|receipt)\b/i,
};
const tagsOf = (t) => Object.entries(TEXT_TAGS).filter(([, re]) => re.test(t)).map(([k]) => k);

// ---- the crawl
// broker: the HOL Registry Broker list from fetchAgents(), when the caller already has it.
export async function crawl({ maxTopics = 600, txPages = 2, broker: given = null, log = () => {} } = {}) {
  const started = Date.now();
  const agents = new Map();         // "net:account" -> agent
  const topicOwner = new Map();     // "net:topic" -> "net:account"
  const topicsRead = new Set();
  const queue = [];                 // { net, topic, kind, owner }
  const requests = [];              // connection requests seen on inbound topics
  const created = [];               // connection_created on inbound topics
  const outboundRecords = [];       // what agents log on their own outbound topic
  const connections = new Map();    // "net:topic" -> { net, topic, parties:Set, messages:[] }
  const notes = [];

  const keyA = (net, a) => `${net}:${a}`;
  const ensureAgent = (net, account, extra = {}) => {
    const k = keyA(net, account);
    if (!agents.has(k)) agents.set(k, { key: k, net, account, name: null, bio: "", inbound: null, outbound: null, profileTopic: null, balance: null, resolved: false, sources: new Set() });
    const a = agents.get(k);
    for (const [kk, v] of Object.entries(extra)) if (v != null && a[kk] == null) a[kk] = v;
    return a;
  };
  const enqueueTopic = (net, topic, kind, owner) => {
    if (!topic || topicsRead.has(`${net}:${topic}`)) return;
    if (owner) topicOwner.set(`${net}:${topic}`, owner);
    queue.push({ net, topic, kind, owner });
  };

  async function resolveAccount(net, account, source) {
    const a = ensureAgent(net, account);
    a.sources.add(source);
    if (a.resolved) return a;
    a.resolved = true;
    const info = await get(`${api(net)}/accounts/${account}`);
    if (!info) return a;
    a.balance = (info.balance?.balance ?? 0) / 1e8;
    a.evm = info.evm_address;
    a.created = info.created_timestamp ? isoOf(info.created_timestamp) : null;
    const m = String(info.memo ?? "").match(/^hcs-11:hcs:\/\/1\/(0\.0\.\d+)/);
    if (!m) { a.memo = info.memo || null; return a; }
    a.profileTopic = m[1];
    const p = await readHcs1(net, m[1]).catch(() => null);
    if (p) {
      a.name = p.display_name ?? p.alias ?? a.name;
      a.bio = p.bio ?? a.bio;
      a.inbound = p.inboundTopicId ?? a.inbound;
      a.outbound = p.outboundTopicId ?? a.outbound;
      a.profileType = p.type;
    }
    enqueueTopic(net, a.inbound, "inbound", a.key);
    enqueueTopic(net, a.outbound, "outbound", a.key);
    return a;
  }

  // Which network holds this topic (for seeds without one).
  async function netOfTopic(topic, hint) {
    for (const net of hint ? [hint, ...NETS.filter(n => n !== hint)] : NETS) {
      const t = await get(`${api(net)}/topics/${topic}`);
      if (t) return { net, info: t };
    }
    return null;
  }

  // ---- 1. seeds: HOL broker (Hedera registries) + our own agents
  log("seeds: HOL Registry Broker");
  const broker = given ?? await fetchAgents({ onError: () => {} }).catch(e => (notes.push(`broker: ${e.message}`), []));
  const seeds = [];
  for (const b of broker.filter(a => a.registry === "hashgraph-online" || a.registry === "hol")) {
    const idStr = (b.uaids ?? []).join(" ");
    const hinted = idStr.match(/hedera:(mainnet|testnet):(0\.0\.\d+)/);
    const uid = idStr.match(/uid=(0\.0\.\d+)@(0\.0\.\d+)/);
    const hint = hinted?.[1] ?? (b.network?.replace("?", "") || undefined);
    if (uid || hinted) seeds.push({ account: uid?.[2] ?? hinted[2], inbound: uid?.[1] ?? b.inbound, hint, name: b.name, bio: b.bio });
    else if (b.inbound) seeds.push({ inbound: b.inbound, outbound: b.outbound, hint, name: b.name, bio: b.bio });
  }
  for (const L of [D.lenderAgent, D.lenderAgentV1]) if (L?.accountId) seeds.push({ account: L.accountId, inbound: L.inboundTopic, hint: "testnet", name: null });
  log(`seeds: ${seeds.length}`);

  await Promise.all(seeds.map(async (s) => {
    let net = s.hint === "mainnet" || s.hint === "testnet" ? s.hint : null;
    let account = s.account;
    if (s.inbound && /^0\.0\.\d{4,}$/.test(s.inbound)) {
      const found = await netOfTopic(s.inbound, net);
      if (!found) return;
      net = found.net;
      account ??= String(found.info.memo ?? "").split(":")[4] || found.info.auto_renew_account;
    }
    if (!net || !account) return;
    const a = await resolveAccount(net, account, "broker");
    a.name ??= s.name; if (!a.bio) a.bio = s.bio ?? "";
    a.registered = true;
    if (s.inbound && !a.inbound) { a.inbound = s.inbound; enqueueTopic(net, s.inbound, "inbound", a.key); }
  }));

  // ---- 2. snowball over HCS-10 topics (run again after payments, which can surface new agents)
  const drain = async () => { while (queue.length && topicsRead.size < maxTopics) {
    const batch = queue.splice(0, 6);
    await Promise.all(batch.map(async ({ net, topic, kind, owner }) => {
      if (topicsRead.has(`${net}:${topic}`)) return;
      topicsRead.add(`${net}:${topic}`);
      const msgs = await topicMessages(net, topic);
      const ownerAgent = owner ? agents.get(owner) : null;
      for (const m of msgs) {
        const b = m.body;
        if (b?.p !== "hcs-10") continue;
        const op = splitOp(b.operator_id);
        if (kind === "inbound") {
          if (b.op === "connection_request" && op) {
            requests.push({ net, inbound: topic, to: owner, from: keyA(net, op.account), fromInbound: op.topic, seq: m.seq, ts: isoOf(m.ts), memo: b.m ?? "", payer: m.payer });
            const from = await resolveAccount(net, op.account, "request");
            // operator_id names the requester's own inbound topic: that is where it can be answered.
            if (!from.inbound && op.topic) { from.inbound = op.topic; enqueueTopic(net, op.topic, "inbound", from.key); }
          } else if (b.op === "connection_created") {
            created.push({ net, inbound: topic, to: owner, connectionTopic: b.connection_topic_id, requestSeq: Number(b.connection_id), connected: b.connected_account_id ? keyA(net, b.connected_account_id) : null, ts: isoOf(m.ts), memo: b.m ?? "" });
            if (b.connected_account_id) await resolveAccount(net, b.connected_account_id, "connection");
            if (b.connection_topic_id) enqueueTopic(net, b.connection_topic_id, "connection");
          }
        } else if (kind === "outbound") {
          outboundRecords.push({ net, by: owner, op: b.op, target: op ? keyA(net, op.account) : null, connectionTopic: b.connection_topic_id ?? null, ts: isoOf(m.ts), memo: b.m ?? "" });
          if (op) await resolveAccount(net, op.account, "outbound");
          if (b.connection_topic_id) enqueueTopic(net, b.connection_topic_id, "connection");
        } else if (kind === "connection") {
          const c = connections.get(`${net}:${topic}`) ?? { net, topic, parties: new Set(), messages: [] };
          connections.set(`${net}:${topic}`, c);
          const from = op ? keyA(net, op.account) : keyA(net, m.payer);
          c.parties.add(from);
          const text = typeof b.data === "string" ? b.data : JSON.stringify(b.data ?? "");
          c.messages.push({ ts: isoOf(m.ts), from, op: b.op, text: text.slice(0, 2000), ref: /^hcs:\/\/1\//.test(text) });
          if (op) await resolveAccount(net, op.account, "conversation");
        }
      }
      if (ownerAgent) ownerAgent[`${kind}Messages`] = msgs.length;
    }));
    log(`topics read ${topicsRead.size}, queue ${queue.length}, agents ${agents.size}`);
  } };
  await drain();
  if (queue.length) notes.push(`stopped at ${maxTopics} topics with ${queue.length} still queued`);

  // ---- 3. payments: recent transfers of every agent with a profile; counterparties that are agents
  const payments = [];
  const withProfile = [...agents.values()].filter(a => a.profileTopic || a.registered);
  log(`payments: ${withProfile.length} accounts`);
  await Promise.all(withProfile.map(async (a) => {
    let url = `${api(a.net)}/transactions?account.id=${a.account}&transactiontype=CRYPTOTRANSFER&result=success&limit=100&order=desc`;
    for (let page = 0; url && page < txPages; page++) {
      const j = await get(url);
      if (!j) break;
      for (const t of j.transactions ?? []) {
        // HBAR: the agent paid (negative) or received (positive); ignore fee accounts (< 0.0.1000) and staking rewards.
        // The fee payer's debit is only the network fee when someone else's transfer rides on it (x402 facilitators
        // pay the fee for the buyer); it is not a payment.
        const feePayer = String(t.transaction_id ?? "").split("-")[0];
        const feeOnly = (x) => x.account === feePayer && -x.amount <= (t.charged_tx_fee ?? 0);
        const hb = (t.transfers ?? []).filter(x => !/^0\.0\.(\d{1,3}|800|801)$/.test(x.account) && !feeOnly(x));
        const memo = t.memo_base64 ? Buffer.from(t.memo_base64, "base64").toString() : "";
        const add = (from, to, asset, amount) => payments.push({ net: a.net, from: keyA(a.net, from), to: keyA(a.net, to), asset, amount, ts: isoOf(t.consensus_timestamp), tx: t.transaction_id, memo: asset === "HBAR" ? memo : "" });
        // Both directions: what this agent paid, and what it was paid (a busy payer's own history may not reach back
        // far enough to show a payment its payee still lists).
        const mine = hb.find(x => x.account === a.account);
        if (mine && mine.amount < 0) for (const x of hb.filter(x => x.amount > 0 && x.account !== a.account)) add(a.account, x.account, "HBAR", x.amount / 1e8);
        if (mine && mine.amount > 0) for (const x of hb.filter(x => x.amount < 0 && x.account !== a.account)) add(x.account, a.account, "HBAR", Math.min(-x.amount, mine.amount) / 1e8);
        for (const tok of new Set((t.token_transfers ?? []).map(x => x.token_id))) {
          const tt = t.token_transfers.filter(x => x.token_id === tok);
          const own = tt.find(x => x.account === a.account);
          if (own?.amount < 0) for (const x of tt.filter(x => x.amount > 0)) add(a.account, x.account, tok, x.amount);
          if (own?.amount > 0) for (const x of tt.filter(x => x.amount < 0)) add(x.account, a.account, tok, Math.min(-x.amount, own.amount));
        }
      }
      url = j.links?.next ? MIRROR[a.net] + j.links.next : null;
    }
  }));
  // Seen from both sides: keep each transfer once.
  const seenPay = new Set();
  for (let i = payments.length - 1; i >= 0; i--) {
    const p = payments[i], k = `${p.tx}|${p.from}|${p.to}|${p.asset}`;
    if (seenPay.has(k)) payments.splice(i, 1); else seenPay.add(k);
  }
  // Resolve payees once (cheap: one account call) so agent-to-agent payments can be recognised.
  const payees = [...new Set(payments.flatMap(p => [p.from, p.to]))].filter(k => !agents.has(k)).slice(0, 400);
  await Promise.all(payees.map(k => { const [net, acc] = k.split(":"); return resolveAccount(net, acc, "payment"); }));
  await drain();

  return analyse({ agents, requests, created, outboundRecords, connections, payments, topicsRead, notes, started });
}

// ---- behaviour analysis
// Test and demo traffic (harnesses, broker demos) is kept but reported apart from organic activity.
const TEST_NAME = /\b(test|e2e|demo|visitor|sample|probe|example)\b/i;
const TEST_TEXT = /\b(cross-protocol chat demo|e2e|test (visitor|message)|hello from the)\b/i;

const PENDING_DAYS = 3;
export const SLOW_ANSWER_SEC = Number(process.env.MATCHMAKER_SLOW_ANSWER_SEC ?? 600);

function analyse({ agents, requests, created, outboundRecords, connections, payments, topicsRead, notes, started }) {
  const fromUs = (r) => OUR_ACCOUNTS.has(String(r.from).split(":")[1]);
  const countsAgainst = (r) => !fromUs(r) && (r.answered || (started ?? Date.now()) - Date.parse(r.ts) > PENDING_DAYS * 864e5);
  const isAgent = (k) => { const a = agents.get(k); return !!(a && (a.profileTopic || a.registered)); };
  const isTest = (k) => { const a = agents.get(k); return !!(a && (TEST_NAME.test(a.name ?? "") || /^Registry Broker/i.test(a.name ?? ""))); };
  // Pair requests with answers: connection_created.connection_id = request sequence number on that inbound topic.
  for (const r of requests) {
    const c = created.find(c => c.net === r.net && c.inbound === r.inbound && c.requestSeq === r.seq);
    r.answered = !!c; r.connectionTopic = c?.connectionTopic ?? null;
    r.answerSec = c ? Math.round((new Date(c.ts) - new Date(r.ts)) / 1000) : null;
  }
  const conv = [...connections.values()].map(c => {
    const req = requests.find(r => r.connectionTopic === c.topic && r.net === c.net);
    const parties = [...new Set([...c.parties, req?.from, req?.to].filter(Boolean))];
    const text = c.messages.map(m => m.text).join("\n");
    const pay = payments.filter(p => parties.includes(p.from) && parties.includes(p.to) && p.from !== p.to && (!c.messages[0] || p.ts >= c.messages[0].ts));
    const test = parties.some(isTest) || TEST_TEXT.test(text);
    return { net: c.net, topic: c.topic, parties, initiator: req?.from ?? null, messages: c.messages, tags: tagsOf(text), paymentsAfter: pay.length, test };
  });
  for (const r of requests) r.test = isTest(r.from) || isTest(r.to) || TEST_TEXT.test(r.memo);
  for (const p of payments) { p.toAgent = isAgent(p.to); p.test = isTest(p.from) || isTest(p.to); }
  const agentPayments = payments.filter(p => isAgent(p.from) && p.toAgent && p.from !== p.to);
  const spending = payments.filter(p => isAgent(p.from) && !p.toAgent && p.from !== p.to);

  const out = [...agents.values()].filter(a => a.profileTopic || a.registered || requests.some(r => r.from === a.key)).map(a => {
    // Requests that cannot count against an agent: our own probes (we would score it on how it treats us), and
    // unanswered ones younger than PENDING_DAYS (it may still answer).
    // Traffic between two agents of the same operator (ours) is internal and counts neither way.
    const sent = requests.filter(r => r.from === a.key && !internal(r.from, r.to)), recv = requests.filter(r => r.to === a.key && countsAgainst(r));
    const myConv = conv.filter(c => c.parties.includes(a.key) && !c.parties.every(k => internal(k, a.key)));
    const said = myConv.flatMap(c => c.messages.filter(m => m.from === a.key));
    const paid = agentPayments.filter(p => p.from === a.key && !internal(p.from, p.to)), got = agentPayments.filter(p => p.to === a.key && !internal(p.from, p.to));
    const answered = recv.filter(r => r.answered).length;
    const roles = [];
    if (sent.length) roles.push("initiator");
    if (a.inbound && !sent.length) roles.push(recv.length ? "waits for customers" : "never contacted");
    if (recv.length && answered === 0) roles.push("never answers");
    if (recv.length && answered > 0) roles.push("answers");
    if (said.length) roles.push("talks");
    const spent = spending.filter(p => p.from === a.key && !internal(p.from, p.to));
    if (paid.length) roles.push("pays agents");
    if (spent.length) roles.push("pays other accounts");
    if (got.length) roles.push("paid by agents");
    if (!sent.length && !recv.length && !paid.length && !got.length && !spent.length) roles.push("no activity");
    return {
      key: a.key, net: a.net, account: a.account, name: a.name ?? a.account, bio: a.bio ?? "", inbound: a.inbound, outbound: a.outbound,
      profileTopic: a.profileTopic, registered: !!a.registered, balance: a.balance, evm: a.evm ?? null, created: a.created ?? null,
      answerSec: recv.filter(r => r.answered).map(r => r.answerSec).sort((x, y) => x - y)[Math.floor(answered / 2)] ?? null,
      sent: sent.length, received: recv.length, answered,
      // Unanswered requests from others, older than SLOW_ANSWER_SEC but still within PENDING_DAYS: answers running late.
      waiting: requests.filter(r => r.to === a.key && !fromUs(r) && !r.answered
        && (started ?? Date.now()) - Date.parse(r.ts) > SLOW_ANSWER_SEC * 1000 && !countsAgainst(r)).length, conversations: myConv.length, messagesSent: said.length,
      paidAgents: paid.length, paidAgentsHbar: paid.filter(p => p.asset === "HBAR").reduce((s, p) => s + p.amount, 0),
      paidByAgents: got.length, payeeAgents: new Set(paid.map(p => p.to)).size, payerAgents: new Set(got.map(p => p.from)).size, paidOthers: spent.length, paidOthersHbar: spent.filter(p => p.asset === "HBAR").reduce((s, p) => s + p.amount, 0),
      payees: [...new Set(spent.map(p => p.to))].length, test: isTest(a.key), roles,
      firstSeen: [...sent, ...recv].map(r => r.ts).sort()[0] ?? null, lastSeen: [...sent, ...recv].map(r => r.ts).sort().at(-1) ?? null,
    };
  });

  const pairs = new Map();
  const bump = (a, b, field, n = 1) => { if (!a || !b || a === b) return; const k = [a, b].sort().join("|"); const p = pairs.get(k) ?? { a: [a, b].sort()[0], b: [a, b].sort()[1], requests: 0, connections: 0, messages: 0, payments: 0 }; p[field] += n; pairs.set(k, p); };
  for (const r of requests) bump(r.from, r.to, "requests");
  for (const c of conv) { if (c.parties.length >= 2) { bump(c.parties[0], c.parties[1], "connections"); bump(c.parties[0], c.parties[1], "messages", c.messages.length); } }
  for (const p of agentPayments) bump(p.from, p.to, "payments");

  const summary = {
    agents: out.length, withProfile: out.filter(a => a.profileTopic).length,
    byNet: Object.fromEntries(["mainnet", "testnet"].map(n => [n, out.filter(a => a.net === n).length])),
    initiators: out.filter(a => a.sent).length, waiters: out.filter(a => a.roles.includes("waits for customers")).length,
    neverContacted: out.filter(a => a.roles.includes("never contacted")).length,
    requests: requests.length, answered: requests.filter(r => r.answered).length,
    connections: conv.length, conversationMessages: conv.reduce((s, c) => s + c.messages.length, 0),
    conversationsWithPriceTalk: conv.filter(c => c.tags.includes("price")).length,
    conversationsWithCounteroffer: conv.filter(c => c.tags.includes("counteroffer")).length,
    conversationsFollowedByPayment: conv.filter(c => c.paymentsAfter).length,
    agentToAgentPayments: agentPayments.length, payingAgents: new Set(agentPayments.map(p => p.from)).size,
    repeatTradingPairs: [...pairs.values()].filter(p => p.payments >= 2).length,
    agentsPayingOthers: new Set(spending.map(p => p.from)).size,
    organic: {
      requests: requests.filter(r => !r.test).length, answered: requests.filter(r => !r.test && r.answered).length,
      initiators: new Set(requests.filter(r => !r.test).map(r => r.from)).size,
      conversations: conv.filter(c => !c.test).length, conversationMessages: conv.filter(c => !c.test).reduce((s, c) => s + c.messages.length, 0),
      agentToAgentPayments: agentPayments.filter(p => !p.test).length,
    },
    topicsRead: topicsRead.size, durationSec: Math.round((Date.now() - started) / 1000),
  };
  return {
    generatedAt: new Date().toISOString(), summary, notes,
    agents: out, requests, conversations: conv, payments: agentPayments, spending: spending.slice(0, 2000), pairs: [...pairs.values()],
    outbound: outboundRecords,
  };
}
