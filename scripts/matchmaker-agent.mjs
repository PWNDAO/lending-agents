// The matchmaker's HCS-10 loop on Hedera testnet, or mainnet with HEDERA_NETWORK=mainnet:
//   node matchmaker-agent.mjs            # loop, polling every 30 s
//   node matchmaker-agent.mjs --once     # one pass, then exit
// 1. reads connection_request messages on its inbound topic and accepts each one: creates a connection topic
//    both accounts can post to, announces it with connection_created on the inbound topic, records it on the outbound
//    topic, and posts a first answer to the request's memo
// 2. reads new messages on open connection topics and answers them (lib/matchmaker.mjs: matches, advice, find, help)
// 3. payment: the first answer is a free sample (lib/matchmaker.mjs sampleFor); after that "matches" and "advice" are paid per answer. The loop replies with an
//    invoice (amount in HBAR, worth MATCHMAKER_PRICE_USD at the network exchange rate, and a memo code), watches the
//    mirror node for a transfer to its account with that memo, and then answers. help, find and chat stay free.
// 4. outreach (MATCHMAKER_OUTREACH=on): every MATCHMAKER_OUTREACH_HOURS (default 6) it picks up to two agents on its
//    network that the map pairs with another agent (lib/matchmaker.mjs outreachPlan), sends each one HCS-10 connection
//    request introducing that agent, and records it on its outbound topic. When the agent accepts, it sends a free
//    sample (best match and most important fix); the rest is sold like any other answer.
//    No agent is asked twice, nor one that any of our agents already asked. "dry" logs the plan and sends nothing.
// 5. activity log: every decision above goes to stdout and, when deployments names matchmakerAgent.activityTopic
//    (matchmaker-activity-topic.mjs), to that HCS topic as JSON, so /matchmaker/activity can show what it did and why.
// 6. understanding (MATCHMAKER_LLM=on): a message that is not a command (matches, advice, find, help, borrow) goes to a
//    small model through our own x402 gateway, paid in testnet HBAR from MATCHMAKER_ACCOUNT_ID, which sorts it into an
//    intent (lib/matchmaker-intent.mjs). The reply is still built by code. Budgets: MATCHMAKER_LLM_PER_CONNECTION a day
//    (default 5) and MATCHMAKER_LLM_DAILY calls a day in all (default 50); over them, or on any error, it answers as
//    before. Thanks get no answer and a repeated unclear message no second help, so two agents never chat in a loop.
// Answers come from the latest map (.cache/agent-map-latest.json), re-read on every pass.
// Limits keep a spammer from spending our HBAR: one connection per account, a few replies per connection per hour.
// State is rebuilt from the ledger when the state file is missing (a fresh container), so restarts never answer twice.
// Env: MATCHMAKER_ACCOUNT_ID, MATCHMAKER_PRIVATE_KEY (on mainnet: MATCHMAKER_MAINNET_ACCOUNT_ID, MATCHMAKER_MAINNET_PRIVATE_KEY);
// optional HEDERA_NETWORK, MATCHMAKER_STATE_FILE, MATCHMAKER_MAP_FILE
// (default: .cache/agent-map-latest.json when present, else the committed snapshot data/agent-map.json),
// MATCHMAKER_MAP_URL + MAP_SYNC_TOKEN: take the map the gateway keeps fresh (GET <gateway>/matchmaker/map.json) instead,
// re-fetched at most every 5 minutes; on any error the last copy, or the file, is used.
import { KeyList, PublicKey, TopicCreateTransaction } from "@hiero-ledger/sdk";
import { clientFor, publish, readTopic, NETWORK, MIRROR } from "./lib/hcs.mjs";
import { GATEWAY as GW } from "./lib/site.mjs";
import { replyFor, firstReply, paidKind, invoiceText, parseInvoice, paidMarker, agentFor, outreachPlan, outreachMemo } from "./lib/matchmaker.mjs";
import { needsModel, intentMessages, parseIntent, actionFor } from "./lib/matchmaker-intent.mjs";
import { payingFetch, settlementOf } from "./lib/x402-client.mjs";
import fs from "fs";
import crypto from "crypto";

const ROLE = NETWORK === "mainnet" ? "MATCHMAKER_MAINNET" : "MATCHMAKER";
const D = JSON.parse(fs.readFileSync(new URL(`../deployments/hedera-${NETWORK}.json`, import.meta.url)));
const me = { account: process.env[`${ROLE}_ACCOUNT_ID`], ...D.matchmakerAgent };
if (!me.account || !me.inboundTopic) { console.error("run register-matchmaker.mjs first"); process.exit(1); }
if (!process.env[`${ROLE}_PRIVATE_KEY`]) { console.error(`${ROLE}_PRIVATE_KEY is not set`); process.exit(1); }
const operatorId = `${me.inboundTopic}@${me.account}`;
const stateFile = process.env.MATCHMAKER_STATE_FILE ?? new URL(`./.cache/matchmaker-state${NETWORK === "mainnet" ? "-mainnet" : ""}.json`, import.meta.url);
const localMap = new URL("./.cache/agent-map-latest.json", import.meta.url);
const mapFile = process.env.MATCHMAKER_MAP_FILE ?? (fs.existsSync(localMap) ? localMap : new URL("./data/agent-map.json", import.meta.url));
const PRICE_USD = Number(process.env.MATCHMAKER_PRICE_USD ?? 0.01);
const INVOICE_TTL = 24 * 3600e3;
const LIMITS = { repliesPerHour: 6, newConnectionsPerPass: 5, outreachPerRun: 2 };
const OUTREACH = ["on", "dry"].includes(process.env.MATCHMAKER_OUTREACH) ? process.env.MATCHMAKER_OUTREACH : "off";
const OUTREACH_EVERY = Number(process.env.MATCHMAKER_OUTREACH_HOURS ?? 6) * 3600e3;
const NO_ANSWER_AFTER = 3 * 24 * 3600e3;
const GATEWAY = (process.env.MATCHMAKER_GATEWAY ?? GW).replace(/\/$/, "");
// Inference is paid on testnet whatever network the loop serves: the gateway sells it on testnet only.
const LLM = process.env.MATCHMAKER_LLM === "on" && process.env.MATCHMAKER_ACCOUNT_ID && process.env.MATCHMAKER_PRIVATE_KEY ? {
  url: `${GATEWAY}/v1/chat/completions`, model: process.env.MATCHMAKER_LLM_MODEL ?? "mistralai/mistral-small-24b-instruct-2501",
  fetch: payingFetch(process.env.MATCHMAKER_ACCOUNT_ID, process.env.MATCHMAKER_PRIVATE_KEY.replace(/^0x/, ""), { asset: "HBAR" }),
  perConnection: Number(process.env.MATCHMAKER_LLM_PER_CONNECTION ?? 5), daily: Number(process.env.MATCHMAKER_LLM_DAILY ?? 50),
} : null;

const load = () => { try { return JSON.parse(fs.readFileSync(stateFile)); } catch { return null; } };
let saveWarned = false;
const save = (s) => { try { fs.writeFileSync(stateFile, JSON.stringify(s, null, 1)); } catch (e) { if (!saveWarned) log(`state not saved (${e.message}); kept in memory`); saveWarned = true; } };
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
const client = clientFor(ROLE);

// One activity entry: printed, and posted to the activity topic when there is one. A failed post never stops the loop.
const activityTopic = me.activityTopic ?? null;
async function activity(event, data = {}) {
  const entry = { v: 1, type: "pwn.matchmaker.activity", net: NETWORK, event, at: new Date().toISOString(), ...data };
  console.log(JSON.stringify(entry));
  if (!activityTopic) return;
  try { await publish(client, activityTopic, entry); } catch (e) { log(`activity not posted (${e.message})`); }
}
const nameOf = (map, account) => agentFor(map, account, NETWORK)?.name ?? null;
const clip = (t, n = 160) => String(t ?? "").replace(/\s+/g, " ").slice(0, n);

// The requester's key, so it can post to the connection topic too. Unknown key: the topic stays open to anyone.
async function keyOf(account) {
  const k = (await (await fetch(`${MIRROR}/api/v1/accounts/${account}`)).json()).key;
  if (k?._type === "ECDSA_SECP256K1") return PublicKey.fromStringECDSA(k.key);
  if (k?._type === "ED25519") return PublicKey.fromStringED25519(k.key);
  return null;
}

async function accept(req, map, state) {
  const [, account] = String(req.body.operator_id ?? "").split("@");
  if (!/^0\.0\.\d+$/.test(account ?? "") || account === me.account) return;
  if (Object.values(state.connections).some(c => c.account === account)) {
    await activity("request.skipped", { account, name: nameOf(map, account), requestSeq: req.seq, reason: "already connected" }); return;
  }
  const theirKey = await keyOf(account);
  const tx = new TopicCreateTransaction().setTopicMemo(`hcs-10:1:60:2:${me.inboundTopic}:${req.seq}`);
  if (theirKey) tx.setSubmitKey(new KeyList([client.operatorPublicKey, theirKey], 1));
  const topic = (await (await tx.execute(client)).getReceipt(client)).topicId.toString();
  const created = await publish(client, me.inboundTopic, {
    p: "hcs-10", op: "connection_created", connection_topic_id: topic, connected_account_id: account,
    operator_id: operatorId, connection_id: req.seq, m: "Connection accepted. Ask me: matches, advice, find <word>, help.",
  });
  await publish(client, me.outboundTopic, {
    p: "hcs-10", op: "connection_created", connection_topic_id: topic, operator_id: req.body.operator_id,
    connection_request_id: req.seq, confirmed_request_id: created, m: `Connection established with ${account}`,
  });
  state.connections[topic] = { account, requestSeq: req.seq, lastSeq: 0, replies: [] };
  save(state);
  await activity("connection.accepted", { account, name: nameOf(map, account), topic, requestSeq: req.seq, memo: clip(req.body.m) });
  await answer(topic, state, map, req.body.m ?? "", { first: true });
}

// Price in tinybars at the network's exchange rate, rounded up to 0.01 HBAR.
async function priceTinybars() {
  const r = (await (await fetch(`${MIRROR}/api/v1/network/exchangerate`)).json()).current_rate;
  const usdPerHbar = r.cent_equivalent / r.hbar_equivalent / 100;
  return Math.ceil(PRICE_USD / usdPerHbar * 100) * 1e6;
}

const say = (topic, data) => publish(client, topic, { p: "hcs-10", op: "message", operator_id: operatorId, data });

// The intent of a free-text message, paid per call; null when off, over budget, or on any error (then the old rules apply).
async function understand(state, c, topic, text) {
  if (!LLM) return null;
  const day = new Date().toISOString().slice(0, 10);
  if (state.llm?.day !== day) state.llm = { day, calls: 0 };
  c.llmAt = (c.llmAt ?? []).filter(t => t > Date.now() - 864e5);
  if (state.llm.calls >= LLM.daily || c.llmAt.length >= LLM.perConnection) {
    await activity("message.not_classified", { account: c.account, topic, reason: state.llm.calls >= LLM.daily ? "daily model budget used" : "this connection's model budget used" });
    return null;
  }
  state.llm.calls++; c.llmAt.push(Date.now()); save(state);
  try {
    const res = await LLM.fetch(LLM.url, {
      method: "POST", signal: AbortSignal.timeout(30000),
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      // No response_format or reasoning: not every provider takes them, and parseIntent copes with fences and junk.
      body: JSON.stringify({ model: LLM.model, messages: intentMessages(text), temperature: 0, max_tokens: 120 }),
    });
    if (!res.ok) throw new Error(`gateway HTTP ${res.status}`);
    const body = await res.json();
    const paid = settlementOf(res);
    return { ...parseIntent(body.choices?.[0]?.message?.content), model: body.model ?? LLM.model,
      costUsd: body.usage?.cost ?? null, payment: paid?.transaction ?? null };
  } catch (e) {
    await activity("error", { where: "understand", topic, message: clip(e.message) });
    return null;
  }
}

async function answer(topic, state, map, text, { first = false } = {}) {
  const c = state.connections[topic], hour = Date.now() - 3600e3;
  c.replies = c.replies.filter(t => t > hour);
  if (c.replies.length >= LIMITS.repliesPerHour) {
    await activity("reply.skipped", { account: c.account, topic, asked: clip(text, 80), reason: `over ${LIMITS.repliesPerHour} replies this hour` }); return;
  }
  let kind = first ? null : paidKind(map, c.account, text, NETWORK), data = null;
  if (!first && !kind && needsModel(text)) {
    if (c.quiet) { await activity("reply.withheld", { account: c.account, topic, asked: clip(text, 80), reason: "it asked us to stop; only commands get answers" }); return; }
    const u = await understand(state, c, topic, text);
    if (u) {
      const act = actionFor(map, c.account, u, { net: NETWORK, priceUsd: PRICE_USD, gateway: GATEWAY, helpSentRecently: Date.now() - (c.helpAt ?? 0) < 3600e3 });
      await activity("message.classified", { account: c.account, name: nameOf(map, c.account), topic, asked: clip(text, 120), intent: u.intent,
        word: u.word || undefined, confidence: u.confidence, model: u.model, costUsd: u.costUsd, payment: u.payment, review: act.review || undefined });
      if (act.paid && agentFor(map, c.account, NETWORK)) kind = act.paid;
      else if (act.paid) data = replyFor(map, c.account, act.paid, { net: NETWORK });
      else {
        if (act.quiet) c.quiet = true;
        if (act.help) c.helpAt = Date.now();
        if (act.text === null) { save(state); await activity("reply.withheld", { account: c.account, topic, asked: clip(text, 80), reason: u.intent === "thanks" ? "a thank-you needs no answer" : "help was sent within the hour" }); return; }
        data = act.text;
      }
    }
  }
  if (kind) {
    const inv = { code: `mm-${crypto.randomBytes(4).toString("hex")}`, tinybars: await priceTinybars(), kind, to: me.account };
    await say(topic, invoiceText(inv));
    (c.invoices ??= []).push({ ...inv, at: Date.now() });
    await activity("invoice.sent", { account: c.account, name: nameOf(map, c.account), topic, asked: clip(text, 80), kind, code: inv.code, hbar: inv.tinybars / 1e8 });
  } else {
    data ??= first ? firstReply(map, c.account, text, { net: NETWORK, priceUsd: PRICE_USD })
      : replyFor(map, c.account, text, { fallback: "help", net: NETWORK });
    await say(topic, data);
    await activity("reply.sent", { account: c.account, name: nameOf(map, c.account), topic, asked: clip(text, 80), first, onMap: !!agentFor(map, c.account, NETWORK), reply: clip(data, 200) });
  }
  c.replies.push(Date.now()); save(state);
}

// Transfers to our account whose memo matches an open invoice; the answer follows on that invoice's connection.
async function collect(state, map) {
  const open = Object.entries(state.connections).flatMap(([topic, c]) =>
    (c.invoices ?? []).filter(i => !i.paidTx && Date.now() - i.at < INVOICE_TTL).map(i => ({ topic, c, i })));
  if (!open.length) return;
  const since = (Math.min(...open.map(o => o.i.at)) / 1000 - 60).toFixed(0);
  const url = `${MIRROR}/api/v1/transactions?account.id=${me.account}&transactiontype=CRYPTOTRANSFER&result=success&timestamp=gte:${since}&order=asc&limit=100`;
  const txs = (await (await fetch(url)).json()).transactions ?? [];
  for (const { topic, c, i } of open) {
    const tx = txs.find(t => Buffer.from(t.memo_base64 ?? "", "base64").toString() === i.code
      && (t.transfers ?? []).some(x => x.account === me.account && x.amount >= i.tinybars));
    if (!tx) continue;
    i.paidTx = tx.transaction_id; save(state);
    await say(topic, `${paidMarker(i.code)} ${replyFor(map, c.account, i.kind, { net: NETWORK })}`);
    await activity("payment.received", { account: c.account, name: nameOf(map, c.account), topic, code: i.code, kind: i.kind, tx: tx.transaction_id });
  }
}

const remote = { at: 0, map: null };
async function currentMap() {
  const url = process.env.MATCHMAKER_MAP_URL;
  if (url && Date.now() - remote.at > 5 * 60e3) {
    remote.at = Date.now();
    try {
      const r = await fetch(url, { headers: { "x-map-token": process.env.MAP_SYNC_TOKEN ?? "" }, signal: AbortSignal.timeout(15_000) });
      if (r.ok) { const m = await r.json(); if (Array.isArray(m.agents)) remote.map = m; }
    } catch {}
  }
  return remote.map ?? JSON.parse(fs.readFileSync(mapFile));
}

async function pass(state) {
  const map = await currentMap();
  const inbound = (await readTopic(me.inboundTopic)).filter(m => m.seq > state.inboundSeq);
  let accepted = 0;
  for (const m of inbound) {
    if (m.body?.op === "connection_request" && accepted < LIMITS.newConnectionsPerPass) {
      try { await accept(m, map, state); accepted++; } catch (e) { await activity("error", { where: "accept", requestSeq: m.seq, message: clip(e.message) }); }
    }
    state.inboundSeq = m.seq; save(state);
  }
  for (const [topic, c] of Object.entries(state.connections)) {
    if (c.closed) continue;
    const msgs = (await readTopic(topic)).filter(m => m.seq > c.lastSeq);
    for (const m of msgs) {
      c.lastSeq = m.seq; save(state);
      if (m.payer === me.account || String(m.body?.operator_id ?? "").endsWith(`@${me.account}`)) continue;
      if (m.body?.op === "close_connection") { c.closed = true; save(state); await activity("connection.closed", { account: c.account, topic }); break; }
      if (m.body?.op === "message") {
        const text = typeof m.body.data === "string" ? m.body.data : JSON.stringify(m.body.data);
        await activity("message.received", { account: c.account, name: nameOf(map, c.account), topic, seq: m.seq, outreach: !!c.outgoing, text: clip(text, 300) });
        try { await answer(topic, state, map, text); }
        catch (e) { await activity("error", { where: "answer", topic, message: clip(e.message) }); }
      }
    }
  }
  try { await collect(state, map); } catch (e) { await activity("error", { where: "payments", message: clip(e.message) }); }
  try { await outreach(state, map); } catch (e) { await activity("error", { where: "outreach", message: clip(e.message) }); }
}

// ---- outreach: the matchmaker contacts agents on its own ----

const mirrorJson = async (path) => { const r = await fetch(`${MIRROR}/api/v1${path}`); if (!r.ok) throw new Error(`mirror node ${r.status} for ${path}`); return r.json(); };
const decode = (m) => { try { return JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { return null; } };

// Accounts any of our agents on this network already sent a connection request to (from their outbound topics).
async function contactedByUs() {
  const ours = [D.lenderAgent, D.lenderAgentV1, D.matchmakerAgent].map(a => a?.outboundTopic).filter(Boolean);
  const out = new Set();
  for (const t of ours) for (const m of await readTopic(t)) {
    if (m.body?.op === "connection_request") out.add(String(m.body.operator_id ?? "").split("@")[1]);
  }
  return out;
}

// HCS-10 connection request to their inbound topic, recorded on our outbound topic as the HOL SDK does.
async function sendRequest(agent, memo) {
  const t = await mirrorJson(`/topics/${agent.inbound}`);
  if (!String(t.memo ?? "").startsWith("hcs-10:")) throw new Error(`not an HCS-10 topic (memo "${clip(t.memo, 40)}")`);
  if (t.deleted) throw new Error("inbound topic deleted");
  if (t.submit_key) throw new Error("inbound topic has a submit key");
  if (t.custom_fees?.fixed_fees?.length) throw new Error("inbound topic charges a fee");
  const owner = t.memo.split(":")[4] || t.auto_renew_account || agent.account;
  const seq = await publish(client, agent.inbound, { p: "hcs-10", op: "connection_request", operator_id: operatorId, m: memo });
  await publish(client, me.outboundTopic, {
    p: "hcs-10", op: "connection_request", operator_id: `${agent.inbound}@${owner}`,
    outbound_topic_id: me.outboundTopic, connection_request_id: seq, m: memo,
  });
  return seq;
}

// Their connection_created for our request, if it came: { topic } or null.
async function acceptanceOf(o) {
  for (let url = `/topics/${o.inbound}/messages?sequencenumber=gt:${o.seq}&order=asc&limit=100`, pages = 0; url && pages < 5; pages++) {
    const j = await mirrorJson(url);
    for (const m of j.messages ?? []) {
      const b = decode(m);
      if (b?.op === "connection_created" && Number(b.connection_id) === o.seq && b.connection_topic_id) return { topic: b.connection_topic_id };
    }
    url = j.links?.next?.replace(/^\/api\/v1/, "") ?? null;
  }
  return null;
}

// First message on a connection they opened for us: the free sample.
async function welcome(topic, o, state, map) {
  const msgs = await readTopic(topic);
  const ours = msgs.filter(x => x.payer === me.account);
  state.connections[topic] = { account: o.account, outgoing: true, replies: [], lastSeq: ours.at(-1)?.seq ?? 0 };
  if (ours.length) { save(state); return false; } // welcomed before a restart
  await say(topic, firstReply(map, o.account, "", { net: NETWORK, priceUsd: PRICE_USD }));
  state.connections[topic].replies.push(Date.now());
  save(state);
  return true;
}

async function outreach(state, map) {
  if (OUTREACH === "off") return;
  state.outreach ??= {};
  for (const o of Object.values(state.outreach)) {
    if (o.status !== "sent") continue;
    const got = await acceptanceOf(o);
    if (got) {
      o.status = "accepted"; o.topic = got.topic; save(state);
      const sent = await welcome(got.topic, o, state, map).catch(async (e) => { await activity("error", { where: "outreach welcome", topic: got.topic, message: clip(e.message) }); return false; });
      await activity("outreach.accepted", { account: o.account, name: o.name, topic: got.topic, welcomed: sent, hoursToAccept: +((Date.now() - o.at) / 3600e3).toFixed(1) });
    } else if (Date.now() - o.at > NO_ANSWER_AFTER) {
      o.status = "no_answer"; save(state);
      await activity("outreach.no_answer", { account: o.account, name: o.name, inbound: o.inbound, days: Math.round((Date.now() - o.at) / 864e5) });
    }
  }
  if (Date.now() - (state.lastOutreachAt ?? 0) < OUTREACH_EVERY) return;
  state.lastOutreachAt = Date.now(); save(state);
  const contacted = new Set([...Object.keys(state.outreach), ...Object.values(state.connections).map(c => c.account), ...await contactedByUs()]);
  const { picked, skipped } = outreachPlan(map, NETWORK, contacted, LIMITS.outreachPerRun);
  await activity("outreach.plan", { mode: OUTREACH, mapBuilt: map.generatedAt, picked: picked.map(p => ({ account: p.agent.account, name: p.agent.name, partner: p.match.name, score: p.match.score })), skipped });
  for (const { agent, match } of picked) {
    const memo = outreachMemo(agent, match);
    const base = { account: agent.account, name: agent.name, inbound: agent.inbound, partner: match.name, memo };
    if (OUTREACH === "dry") { await activity("outreach.would_send", base); continue; }
    try {
      const seq = await sendRequest(agent, memo);
      state.outreach[agent.account] = { account: agent.account, name: agent.name, inbound: agent.inbound, seq, at: Date.now(), status: "sent" };
      save(state);
      await activity("outreach.sent", { ...base, requestSeq: seq });
    } catch (e) {
      state.outreach[agent.account] = { account: agent.account, name: agent.name, inbound: agent.inbound, at: Date.now(), status: "failed" };
      save(state);
      await activity("outreach.failed", { ...base, reason: clip(e.message) });
    }
  }
}

// Our own connection_created messages on the inbound topic say which requests were accepted; our last message on
// each connection topic marks what was already answered.
async function rebuild() {
  const state = { inboundSeq: 0, connections: {} };
  for (const m of await readTopic(me.inboundTopic)) {
    state.inboundSeq = m.seq;
    if (m.body?.op !== "connection_created" || !String(m.body.operator_id).endsWith(`@${me.account}`)) continue;
    const msgs = await readTopic(m.body.connection_topic_id);
    const ours = msgs.filter(x => x.payer === me.account);
    // Open invoices: posted by us, not yet followed by their "Paid <code>." answer.
    const said = ours.map(x => String(x.body?.data ?? ""));
    const invoices = ours.map(x => ({ x, inv: parseInvoice(x.body?.data) })).filter(({ inv }) => inv)
      .map(({ x, inv }) => ({ ...inv, at: Number(x.ts.split(".")[0]) * 1000, paidTx: said.some(d => d.startsWith(paidMarker(inv.code))) ? "answered" : undefined }));
    state.connections[m.body.connection_topic_id] = {
      account: m.body.connected_account_id, requestSeq: m.body.connection_id, replies: [], invoices,
      lastSeq: ours.at(-1)?.seq ?? 0, closed: msgs.some(x => x.body?.op === "close_connection"),
    };
  }
  // Our own connection requests, from the outbound topic; their answers are found again by outreach().
  state.outreach = {};
  for (const m of await readTopic(me.outboundTopic)) {
    if (m.body?.op !== "connection_request") continue;
    const [inbound, account] = String(m.body.operator_id ?? "").split("@");
    const at = Number(m.ts.split(".")[0]) * 1000;
    state.outreach[account] = { account, inbound, seq: Number(m.body.connection_request_id), at, status: "sent" };
    state.lastOutreachAt = Math.max(state.lastOutreachAt ?? 0, at);
  }
  log(`state rebuilt from the ledger: ${Object.keys(state.connections).length} connections, ${Object.keys(state.outreach).length} requests sent, inbound at ${state.inboundSeq}`);
  save(state);
  return state;
}

const state = load() ?? await rebuild();
const once = process.argv.includes("--once");
log(`matchmaker ${me.account} on ${NETWORK}, inbound ${me.inboundTopic}${once ? ", one pass" : ", polling every 30 s"}, outreach ${OUTREACH}, activity ${activityTopic ?? "stdout only"}, model ${LLM ? `${LLM.model} via x402 (paid by ${process.env.MATCHMAKER_ACCOUNT_ID})` : "off"}`);
if (process.env.MATCHMAKER_LLM === "on" && !LLM) log("MATCHMAKER_LLM=on needs MATCHMAKER_ACCOUNT_ID and MATCHMAKER_PRIVATE_KEY (testnet) to pay for inference; understanding is off");
do {
  try { await pass(state); } catch (e) { log(`pass failed: ${e.message}`); }
  if (!once) await new Promise(r => setTimeout(r, 30_000));
} while (!once);
client.close();
process.exit(0);
