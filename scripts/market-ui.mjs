// Local web UI for the agent market: who registers, who looks for whom, live loan requests and offers.
//   node market-ui.mjs [--port 8787] [--broker-interval 60] [--topic-interval 15] [--crawl-interval 60 (minutes)]
//   then open http://localhost:8787 (agent map: http://localhost:8787/map, data from agent-map.mjs)
// Read-only: it polls the HOL Registry Broker and the Hedera mirror node and streams events to the page (SSE).
// Shared logic: lib/market.mjs. CLI with the same data: agent-market.mjs.
import http from "http";
import fs from "fs";
import { D, MIRROR, CATEGORIES, PROSPECTS, OUR_ACCOUNTS, OUR_TOPICS, fetchAgents, topicMessagesAfter, tsToIso, describePwn } from "./lib/market.mjs";
import { readTopic } from "./lib/hcs.mjs";
import { crawl } from "./lib/crawler.mjs";
import { buildMap } from "./agent-map.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg("port", 8787));
const BROKER_MS = Number(arg("broker-interval", 60)) * 1000;
const TOPIC_MS = Number(arg("topic-interval", 15)) * 1000;
const PAGE = new URL("./market-ui/index.html", import.meta.url);
const CRAWL_MS = Number(arg("crawl-interval", 60)) * 60 * 1000; // minutes
const CRAWL_FILE = new URL("./.cache/crawl-latest.json", import.meta.url);
const MAP_PAGE = new URL("./market-ui/map.html", import.meta.url);
const MAP_FILE = new URL("./.cache/agent-map-latest.json", import.meta.url);
const SHIPPED_MAP = new URL("./data/agent-map-full.json.gz", import.meta.url);
// Agent map (agent-map.mjs): served from its last snapshot; rebuilt only on request (it calls a model).
const mapState = { running: false, progress: null, error: null, startedAt: null };
async function rebuildMap() {
  if (mapState.running) return;
  Object.assign(mapState, { running: true, progress: null, error: null, startedAt: new Date().toISOString() });
  // Answers come from data/session-*.json and data/seed-*.json first; the model (OPEN_ROUTER_API_KEY) only fills
  // what they lack. Without a key, agents and pairs the files lack stay unclassified and unjudged.
  try { await buildMap({ session: true, fill: !!process.env.OPEN_ROUTER_API_KEY, log: (m) => { mapState.progress = m; } }); }
  catch (e) { mapState.error = e.message; noteError("agent map", e); }
  mapState.running = false;
}

// ---- state
let agents = [];                  // latest snapshot from the broker
const sig = new Map();            // agent key -> signature, to spot changes
const events = [];                // newest last, capped
const MAX_EVENTS = 2000;
const cursors = {};               // topic key -> last consensus timestamp
const topicNet = {};              // topicId -> "testnet" | "mainnet" | null (not found)
const status = { broker: null, topics: null, errors: [] };
const clients = new Set();
let nextId = 1;

const keyOf = (a) => a.uaids[0];
const brief = (a) => a && { key: keyOf(a), name: a.name, registry: a.registry, ours: !!a.ours };
const byTopic = () => {
  const m = new Map();
  for (const a of agents) { if (a.inbound) m.set(a.inbound, a); if (a.outbound) m.set(a.outbound, a); }
  return m;
};

function broadcast(msg) {
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of clients) res.write(data);
}

function push(ev, { live = true } = {}) {
  ev.id = nextId++;
  ev.live = live;
  // Ours: anything on our topics, from our accounts, or about our agents.
  ev.ours = OUR_TOPICS.has(ev.topic) || OUR_ACCOUNTS.has(ev.from) || !!ev.agent?.ours || !!ev.peer?.ours;
  events.push(ev);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  broadcast({ type: "event", event: ev });
}

function noteError(where, e) {
  const msg = `${where}: ${e.message ?? e}`;
  status.errors.unshift({ at: new Date().toISOString(), msg });
  status.errors.length = Math.min(status.errors.length, 10);
  console.error(msg);
}

// ---- broker poll: registrations, new and changed agents
async function pollBroker(first) {
  const list = await fetchAgents({ onError: (q, e) => noteError(`broker "${q}"`, e) });
  const fresh = [];
  for (const a of list) {
    const s = `${a.bio}|${a.offers}|${a.wants}`;
    const old = sig.get(keyOf(a));
    sig.set(keyOf(a), s);
    if (first || old === s) continue;
    fresh.push([a, old ? "agent.changed" : "agent.new"]);
  }
  agents = list;
  if (first) {
    // History: registrations the registry recorded, oldest first, so the log tells the story so far.
    for (const a of list.filter(a => a.registeredAt).sort((x, y) => x.registeredAt.localeCompare(y.registeredAt)))
      push({ kind: "agent.registered", ts: a.registeredAt, source: a.registry, agent: brief(a),
        title: `${a.name} registered`, detail: a.bio, cats: a.offers, wants: a.wants }, { live: false });
  }
  for (const [a, kind] of fresh)
    push({ kind, ts: new Date().toISOString(), source: a.registry, agent: brief(a),
      title: kind === "agent.new" ? `${a.name} appeared in ${a.registry}` : `${a.name} changed its profile`,
      detail: a.bio, cats: a.offers, wants: a.wants });
  status.broker = { at: new Date().toISOString(), agents: list.length };
  broadcast({ type: "agents", count: list.length, status });
}

// ---- topic poll: our offers topic + HCS-10 inbound/outbound topics
async function networkOf(topicId, hint) {
  if (topicId in topicNet) return topicNet[topicId];
  const order = hint === "mainnet" ? ["mainnet", "testnet"] : ["testnet", "mainnet"];
  for (const net of order) {
    const r = await fetch(`${MIRROR[net]}/api/v1/topics/${topicId}`).catch(() => null);
    if (r?.ok) return (topicNet[topicId] = net);
  }
  return (topicNet[topicId] = null);
}

async function pollTopic(net, topicId, first, handle) {
  const k = `${net}:${topicId}`;
  const msgs = await topicMessagesAfter(net, topicId, cursors[k], first ? 25 : 10);
  for (const m of msgs) { cursors[k] = m.ts; handle(m, !first); }
}

async function pollTopics(first) {
  // 1. PWN offers topic: explicit loan demand (pwn.request) and supply (pwn.offer)
  // Offers exceed 1024 bytes and arrive in chunks; readTopic joins them.
  const offerMsgs = (await readTopic(D.offersTopic)).filter(m => m.seq > (cursors.offers ?? 0));
  for (const m of offerMsgs) {
    cursors.offers = m.seq;
    const live = !first, b = m.body;
    if (!["pwn.request", "pwn.offer"].includes(b?.type)) continue;
    const isReq = b.type === "pwn.request";
    push({
      kind: b.type, ts: tsToIso(m.ts), source: `topic ${D.offersTopic}`, topic: D.offersTopic, network: "testnet", seq: m.seq,
      from: m.payer, title: `${isReq ? "Loan request" : "Loan offer"} #${m.seq}${b.inReplyTo ? ` → reply to #${b.inReplyTo}` : ""}`,
      detail: describePwn(b) + (b.note ? ` — "${b.note}"` : "") + (b.rationale ? ` — ${b.rationale}` : ""),
      cats: ["lending"], wants: isReq ? ["lending"] : [], body: b,
    }, { live });
  }

  // 2. HCS-10 topics: inbound = who asks to connect to an agent, outbound = what the agent itself did
  const owners = byTopic();
  const ours = D.lenderAgent ?? {};
  const topics = new Map();
  for (const a of agents) {
    if (a.inbound) topics.set(a.inbound, { a, dir: "inbound" });
    if (a.outbound) topics.set(a.outbound, { a, dir: "outbound" });
  }
  if (ours.inboundTopic && !topics.has(ours.inboundTopic)) topics.set(ours.inboundTopic, { a: { name: "PWN Lender Agent (us)", uaids: ["ours"], registry: "hashgraph-online", ours: true }, dir: "inbound" });
  if (ours.outboundTopic && !topics.has(ours.outboundTopic)) topics.set(ours.outboundTopic, { a: { name: "PWN Lender Agent (us)", uaids: ["ours"], registry: "hashgraph-online", ours: true }, dir: "outbound" });

  for (const [topicId, { a, dir }] of topics) {
    if (!/^0\.0\.\d{4,}$/.test(topicId)) continue; // placeholders like 0.0.1111 in test registrations
    const net = await networkOf(topicId, a.network);
    if (!net) continue;
    await pollTopic(net, topicId, first, (m, live) => {
      const b = m.body;
      if (b?.p !== "hcs-10") return;
      const op = b.op ?? "message";
      const fromId = b.operator_id?.split("@")[1] ?? b.operator_id ?? m.payer;
      const peerTopic = b.operator_id?.split("@")[0];
      const peer = peerTopic ? owners.get(peerTopic) : null;
      const who = peer?.name ?? fromId;
      const title = dir === "inbound"
        ? (op === "connection_request" ? `${who} asks to connect to ${a.name}` : `${a.name} inbound: ${op} from ${who}`)
        : `${a.name} ${op.replace(/_/g, " ")}${b.connection_topic_id ? ` (connection topic ${b.connection_topic_id})` : ""}`;
      push({
        kind: `hcs10.${op}`, ts: tsToIso(m.ts), source: `HCS-10 ${dir}`, topic: topicId, network: net, seq: m.seq,
        from: fromId, agent: brief(a.uaids ? a : null), peer: brief(peer), title, detail: b.m ?? "", cats: [], wants: [],
      }, { live });
    });
  }
  status.topics = { at: new Date().toISOString(), watched: topics.size + 1 };
  broadcast({ type: "status", status });
}

async function loop(fn, ms, name) {
  for (let first = true; ; first = false) {
    try { await fn(first); } catch (e) { noteError(name, e); }
    await new Promise(r => setTimeout(r, ms));
  }
}

// ---- behaviour crawl (lib/crawler.mjs): load the last snapshot, refresh in the background
let behaviour = fs.existsSync(CRAWL_FILE) ? JSON.parse(fs.readFileSync(CRAWL_FILE)) : null;
const crawlState = { running: false, progress: "", error: null };
async function runCrawl() {
  if (crawlState.running) return;
  Object.assign(crawlState, { running: true, progress: "starting", error: null });
  broadcast({ type: "crawl", crawl: crawlState });
  try {
    behaviour = await crawl({ log: (m) => { crawlState.progress = m; broadcast({ type: "crawl", crawl: crawlState }); } });
    fs.mkdirSync(new URL("./.cache/", import.meta.url), { recursive: true });
    fs.writeFileSync(CRAWL_FILE, JSON.stringify(behaviour));
  } catch (e) { crawlState.error = e.message; noteError("crawl", e); }
  crawlState.running = false;
  broadcast({ type: "crawl", crawl: crawlState, done: true });
}

// ---- http
const json = (res, obj) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return fs.createReadStream(PAGE).pipe(res);
  }
  if (url.pathname === "/api/state")
    return json(res, {
      agents, events, status, categories: Object.keys(CATEGORIES),
      prospects: PROSPECTS.map(({ id, label, pitch }) => ({ id, label, pitch })),
      config: { offersTopic: D.offersTopic, lender: D.lenderAgent ?? null, brokerSec: BROKER_MS / 1000, topicSec: TOPIC_MS / 1000 },
    });
  if (url.pathname === "/map") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return fs.createReadStream(MAP_PAGE).pipe(res);
  }
  if (url.pathname === "/api/agent-map") {
    // Until a map is built here, the one committed with the repo (agent-map.mjs --save-seed).
    if (!fs.existsSync(MAP_FILE)) {
      if (!fs.existsSync(SHIPPED_MAP)) { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "no map yet: run node agent-map.mjs" })); }
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      return fs.createReadStream(SHIPPED_MAP).pipe(res);
    }
    res.writeHead(200, { "content-type": "application/json" });
    return fs.createReadStream(MAP_FILE).pipe(res);
  }
  if (url.pathname === "/api/agent-map/status") return json(res, mapState);
  if (url.pathname === "/api/agent-map/rebuild" && req.method === "POST") { rebuildMap(); return json(res, { started: true }); }
  if (url.pathname === "/api/behaviour") return json(res, { behaviour, crawl: crawlState });
  if (url.pathname === "/api/crawl" && req.method === "POST") { runCrawl(); return json(res, { started: true }); }
  if (url.pathname === "/api/stream") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify({ type: "hello", status })}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 20000);
    req.on("close", () => { clearInterval(ping); clients.delete(res); });
    return;
  }
  res.writeHead(404).end("not found");
});

server.listen(PORT, () => console.log(`agent market UI on http://localhost:${PORT} (broker every ${BROKER_MS / 1000}s, topics every ${TOPIC_MS / 1000}s)`));

// Crawl when the snapshot is missing or old, then on a timer.
if (!behaviour || Date.now() - new Date(behaviour.generatedAt) > CRAWL_MS) setTimeout(runCrawl, 5000);
setInterval(runCrawl, CRAWL_MS);

// Broker first (topics need the agent list), then both loops run independently.
await pollBroker(true).catch(e => noteError("broker", e));
loop((first) => pollTopics(first), TOPIC_MS, "topics");
await new Promise(r => setTimeout(r, BROKER_MS));
loop(() => pollBroker(false), BROKER_MS, "broker");
