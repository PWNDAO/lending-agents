// The matchmaker's HCS-10 loop on Hedera testnet:
//   node matchmaker-agent.mjs            # loop, polling every 30 s
//   node matchmaker-agent.mjs --once     # one pass, then exit
// 1. reads connection_request messages on its inbound topic and accepts each one: creates a connection topic
//    both accounts can post to, announces it with connection_created on the inbound topic, records it on the outbound
//    topic, and posts a first answer to the request's memo
// 2. reads new messages on open connection topics and answers them (lib/matchmaker.mjs: matches, advice, find, help)
// Answers come from the latest map (.cache/agent-map-latest.json), re-read on every pass. No model is called.
// Limits keep a spammer from spending our HBAR: one connection per account, a few replies per connection per hour.
// State is rebuilt from the ledger when the state file is missing (a fresh container), so restarts never answer twice.
// Env: MATCHMAKER_ACCOUNT_ID, MATCHMAKER_PRIVATE_KEY; optional MATCHMAKER_STATE_FILE, MATCHMAKER_MAP_FILE
// (default: .cache/agent-map-latest.json when present, else the committed snapshot data/agent-map.json).
import { KeyList, PublicKey, TopicCreateTransaction } from "@hiero-ledger/sdk";
import { clientFor, publish, readTopic } from "./lib/hcs.mjs";
import { replyFor } from "./lib/matchmaker.mjs";
import fs from "fs";

const MIRROR = process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const D = JSON.parse(fs.readFileSync(new URL("../deployments/hedera-testnet.json", import.meta.url)));
const me = { account: process.env.MATCHMAKER_ACCOUNT_ID, ...D.matchmakerAgent };
if (!me.account || !me.inboundTopic) { console.error("run register-matchmaker.mjs first"); process.exit(1); }
if (!process.env.MATCHMAKER_PRIVATE_KEY) { console.error("MATCHMAKER_PRIVATE_KEY is not set"); process.exit(1); }
const operatorId = `${me.inboundTopic}@${me.account}`;
const stateFile = process.env.MATCHMAKER_STATE_FILE ?? new URL("./.cache/matchmaker-state.json", import.meta.url);
const localMap = new URL("./.cache/agent-map-latest.json", import.meta.url);
const mapFile = process.env.MATCHMAKER_MAP_FILE ?? (fs.existsSync(localMap) ? localMap : new URL("./data/agent-map.json", import.meta.url));
const LIMITS = { repliesPerHour: 6, newConnectionsPerPass: 5 };

const load = () => { try { return JSON.parse(fs.readFileSync(stateFile)); } catch { return null; } };
let saveWarned = false;
const save = (s) => { try { fs.writeFileSync(stateFile, JSON.stringify(s, null, 1)); } catch (e) { if (!saveWarned) log(`state not saved (${e.message}); kept in memory`); saveWarned = true; } };
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
const client = clientFor("MATCHMAKER");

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
  await answer(topic, state, map, req.body.m ?? "");
}

async function answer(topic, state, map, text) {
  const c = state.connections[topic], hour = Date.now() - 3600e3;
  c.replies = c.replies.filter(t => t > hour);
  if (c.replies.length >= LIMITS.repliesPerHour) { log(`${topic}: reply limit reached, skipped`); return; }
  await publish(client, topic, { p: "hcs-10", op: "message", operator_id: operatorId, data: replyFor(map, c.account, text) });
  c.replies.push(Date.now()); save(state);
  log(`${topic}: answered ${c.account} (${JSON.stringify(String(text).slice(0, 40))})`);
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
    state.connections[m.body.connection_topic_id] = {
      account: m.body.connected_account_id, requestSeq: m.body.connection_id, replies: [],
      lastSeq: ours.at(-1)?.seq ?? 0, closed: msgs.some(x => x.body?.op === "close_connection"),
    };
  }
  log(`state rebuilt from the ledger: ${Object.keys(state.connections).length} connections, inbound at ${state.inboundSeq}`);
  save(state);
  return state;
}

const state = load() ?? await rebuild();
const once = process.argv.includes("--once");
log(`matchmaker ${me.account}, inbound ${me.inboundTopic}${once ? ", one pass" : ", polling every 30 s"}`);
do {
  try { await pass(state); } catch (e) { log(`pass failed: ${e.message}`); }
  if (!once) await new Promise(r => setTimeout(r, 30_000));
} while (!once);
client.close();
process.exit(0);
