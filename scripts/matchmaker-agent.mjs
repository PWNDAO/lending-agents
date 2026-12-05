// The matchmaker's HCS-10 loop on Hedera testnet, or mainnet with HEDERA_NETWORK=mainnet:
//   node matchmaker-agent.mjs            # loop, polling every 30 s
//   node matchmaker-agent.mjs --once     # one pass, then exit
// 1. reads connection_request messages on its inbound topic and accepts each one: creates a connection topic
//    both accounts can post to, announces it with connection_created on the inbound topic, records it on the outbound
//    topic, and posts a first answer to the request's memo
// 2. reads new messages on open connection topics and answers them (lib/matchmaker.mjs: matches, advice, find, help)
// 3. payment: the first answer is free; after that "matches" and "advice" are paid per answer. The loop replies with an
//    invoice (amount in HBAR, worth MATCHMAKER_PRICE_USD at the network exchange rate, and a memo code), watches the
//    mirror node for a transfer to its account with that memo, and then answers. help, find and chat stay free.
// Answers come from the latest map (.cache/agent-map-latest.json), re-read on every pass. No model is called.
// Limits keep a spammer from spending our HBAR: one connection per account, a few replies per connection per hour.
// State is rebuilt from the ledger when the state file is missing (a fresh container), so restarts never answer twice.
// Env: MATCHMAKER_ACCOUNT_ID, MATCHMAKER_PRIVATE_KEY (on mainnet: MATCHMAKER_MAINNET_ACCOUNT_ID, MATCHMAKER_MAINNET_PRIVATE_KEY);
// optional HEDERA_NETWORK, MATCHMAKER_STATE_FILE, MATCHMAKER_MAP_FILE
// (default: .cache/agent-map-latest.json when present, else the committed snapshot data/agent-map.json).
import { KeyList, PublicKey, TopicCreateTransaction } from "@hiero-ledger/sdk";
import { clientFor, publish, readTopic, NETWORK, MIRROR } from "./lib/hcs.mjs";
import { replyFor, paidKind, invoiceText, parseInvoice, paidMarker } from "./lib/matchmaker.mjs";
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
const LIMITS = { repliesPerHour: 6, newConnectionsPerPass: 5 };

const load = () => { try { return JSON.parse(fs.readFileSync(stateFile)); } catch { return null; } };
let saveWarned = false;
const save = (s) => { try { fs.writeFileSync(stateFile, JSON.stringify(s, null, 1)); } catch (e) { if (!saveWarned) log(`state not saved (${e.message}); kept in memory`); saveWarned = true; } };
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
const client = clientFor(ROLE);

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
    log(`request ${req.seq} from ${account}: already connected, skipped`); return;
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
  log(`request ${req.seq} from ${account}: connection ${topic}`);
  await answer(topic, state, map, req.body.m ?? "", { first: true });
}

// Price in tinybars at the network's exchange rate, rounded up to 0.01 HBAR.
async function priceTinybars() {
  const r = (await (await fetch(`${MIRROR}/api/v1/network/exchangerate`)).json()).current_rate;
  const usdPerHbar = r.cent_equivalent / r.hbar_equivalent / 100;
  return Math.ceil(PRICE_USD / usdPerHbar * 100) * 1e6;
}

const say = (topic, data) => publish(client, topic, { p: "hcs-10", op: "message", operator_id: operatorId, data });

async function answer(topic, state, map, text, { first = false } = {}) {
  const c = state.connections[topic], hour = Date.now() - 3600e3;
  c.replies = c.replies.filter(t => t > hour);
  if (c.replies.length >= LIMITS.repliesPerHour) { log(`${topic}: reply limit reached, skipped`); return; }
  const kind = first ? null : paidKind(map, c.account, text, NETWORK);
  if (kind) {
    const inv = { code: `mm-${crypto.randomBytes(4).toString("hex")}`, tinybars: await priceTinybars(), kind, to: me.account };
    await say(topic, invoiceText(inv));
    (c.invoices ??= []).push({ ...inv, at: Date.now() });
    log(`${topic}: invoice ${inv.code} for ${kind}, ${inv.tinybars / 1e8} HBAR`);
  } else {
    let data = replyFor(map, c.account, text, { fallback: first ? "matches" : "help", net: NETWORK });
    if (first) data += `\n\nThis first answer is free. Next: "matches" or "advice" cost about $${PRICE_USD} in HBAR each (I send the amount and a memo); help and find <word> are free.`;
    await say(topic, data);
    log(`${topic}: answered ${c.account} (${JSON.stringify(String(text).slice(0, 40))})`);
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
    log(`${topic}: paid ${i.code} (${tx.transaction_id}), sent ${i.kind}`);
  }
}

async function pass(state) {
  const map = JSON.parse(fs.readFileSync(mapFile));
  const inbound = (await readTopic(me.inboundTopic)).filter(m => m.seq > state.inboundSeq);
  let accepted = 0;
  for (const m of inbound) {
    if (m.body?.op === "connection_request" && accepted < LIMITS.newConnectionsPerPass) {
      try { await accept(m, map, state); accepted++; } catch (e) { log(`request ${m.seq}: ${e.message}`); }
    }
    state.inboundSeq = m.seq; save(state);
  }
  for (const [topic, c] of Object.entries(state.connections)) {
    if (c.closed) continue;
    const msgs = (await readTopic(topic)).filter(m => m.seq > c.lastSeq);
    for (const m of msgs) {
      c.lastSeq = m.seq; save(state);
      if (m.payer === me.account || String(m.body?.operator_id ?? "").endsWith(`@${me.account}`)) continue;
      if (m.body?.op === "close_connection") { c.closed = true; save(state); log(`${topic}: closed by ${c.account}`); break; }
      if (m.body?.op === "message") {
        try { await answer(topic, state, map, typeof m.body.data === "string" ? m.body.data : JSON.stringify(m.body.data)); }
        catch (e) { log(`${topic}: ${e.message}`); }
      }
    }
  }
  try { await collect(state, map); } catch (e) { log(`payments: ${e.message}`); }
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
  log(`state rebuilt from the ledger: ${Object.keys(state.connections).length} connections, inbound at ${state.inboundSeq}`);
  save(state);
  return state;
}

const state = load() ?? await rebuild();
const once = process.argv.includes("--once");
log(`matchmaker ${me.account} on ${NETWORK}, inbound ${me.inboundTopic}${once ? ", one pass" : ", polling every 30 s"}`);
do {
  try { await pass(state); } catch (e) { log(`pass failed: ${e.message}`); }
  if (!once) await new Promise(r => setTimeout(r, 30_000));
} while (!once);
client.close();
process.exit(0);
