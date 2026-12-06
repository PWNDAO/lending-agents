// Map of Hedera agents: who they are, how they behave, what contacting them would cost, and who could help whom.
//   node agent-map.mjs                  # fetch everything (broker, HCS-10 crawl, mirror node, endpoint probes),
//                                       # classify with a model (cached), then score
//   node agent-map.mjs --rescore        # score the last fetched index again (model only for uncached agents)
//   node agent-map.mjs --no-ai          # keyword categories only, no model calls
//   node agent-map.mjs --session        # answers from data/session-*.json (Claude Code session), no model calls
//   node agent-map.mjs --fill           # session answers, and the model (blind, cached) only for what they lack
//   node agent-map.mjs --model claude-opus-5-5   # any model id; claude-* goes to the Anthropic API directly
//   node agent-map.mjs --no-probe       # skip the GET on HTTP endpoints (and the x402 audit)
//   node agent-map.mjs --no-audit       # probe, but skip the x402 seller audit (lib/x402-audit.mjs)
//   node agent-map.mjs --no-bazaar      # skip x402 sellers from the facilitators' Bazaar (lib/bazaar.mjs)
//   node agent-map.mjs --no-erc8004     # skip agents from the ERC-8004 Identity Registry on Hedera (lib/erc8004.mjs)
//   node agent-map.mjs --no-discovery --explore 0.2 --per-agent 6   # candidate sources (docs/agent-map.md, "Pairs")
//   node agent-map.mjs --rescore --fill --save-seed   # also write data/seed-*.json and data/agent-map-full.json.gz
//   node agent-map.mjs --max-topics 600 --json
// Writes scripts/.cache/agent-index-latest.json (raw) and agent-map-latest.json plus a dated copy (scored).
// View it at http://localhost:8787/map (node market-ui.mjs).
// Read-only towards agents and the ledger: no keys, no transactions, no messages. The model step sends public
// registry descriptions to OpenRouter (OPEN_ROUTER_API_KEY, AGENT_MAP_MODEL).
// Sources (HOL registry broker, HCS-10 crawl, Blocky402 Bazaar, ERC-8004 registry) and scoring: lib/agent-index.mjs, lib/agent-classify.mjs, lib/agent-score.mjs.
import fs from "fs";
import zlib from "zlib";
import { buildIndex } from "./lib/agent-index.mjs";
import { scoreIndex, applyJudgement, matchable, MIN_FIT, MIN_CONFIDENCE } from "./lib/agent-score.mjs";
import { classifyAgents, discoverPartners, judgePairs, sessionClasses, sessionPairs, seedOf, DEFAULT_MODEL } from "./lib/agent-classify.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const has = (k) => process.argv.includes(`--${k}`);
// AGENT_MAP_DIR: where the index, the full map and the slim snapshot go (default: .cache/ and data/ next to this file).
const OUT = () => process.env.AGENT_MAP_DIR;
const cache = (f) => (OUT() ? `${OUT()}/${f}` : new URL(`./.cache/${f}`, import.meta.url));
const say = (m) => process.stderr.write(`  ${m}\n`);

// Slim copy of the map for the matchmaker's replies (lib/matchmaker.mjs reads only these fields).
export function snapshotOf(map) {
  const pick = (o, keys) => Object.fromEntries(keys.filter(k => o?.[k] !== undefined).map(k => [k, o[k]]));
  return {
    generatedAt: map.generatedAt, classify: map.classify?.model,
    agents: map.agents.filter(a => !a.demo).map(a => ({
      ...pick(a, ["id", "uaid", "name", "net", "account", "inbound", "endpoint", "channel", "copies", "x402", "priceUsd", "demo", "ours", "tier", "emoji"]),
      ...(a.erc8004 && { erc8004: { ...pick(a.erc8004, ["agentId", "owner"]), ...(a.erc8004.reputation && { reputation: pick(a.erc8004.reputation, ["clients", "knownClients", "negativeClients", "feedback"]) }),
        ...(a.erc8004.validation && { validation: pick(a.erc8004.validation, ["validators", "passedBy", "failedBy", "self", "pending"]) }) } }),
      bio: a.bio ?? "",
      behaviour: a.behaviour ? pick(a.behaviour, ["received", "answered", "answerSec", "waiting"]) : null,
      ...(a.audit && { audit: a.audit.findings.map(f => pick(f, ["id", "severity", "fix"])) }),
      ai: a.ai ? pick(a.ai, ["real", "summary", "offers"]) : null,
      risk: { score: a.risk.score, reasons: a.risk.reasons.map(r => ({ why: r.why })) },
      value: { score: a.value.score },
    })),
    pairs: map.pairs.map(p => ({ ...pick(p, ["a", "b", "score", "mutual", "fit", "confidence", "fitWhy", "relevance", "readiness"]),
      ...(p.dirs && { dirs: p.dirs.map(d => pick(d, ["buyer", "seller", "fit", "confidence", "type", "why", "next"])) }) })),
  };
}

// session: answers from data/session-*.json. fill: with session, ask the model only for what those files lack, at
// most limits.agents agents and limits.pairs pairs per run (the rest waits for the next run); offline: no model calls.
// discovery: let a model pick each agent's partners from the whole catalogue (on by default; AGENT_MAP_DISCOVERY=off).
// explore: share of the judged pairs drawn at random from pairs nothing proposed (AGENT_MAP_EXPLORE, default 0.2).
// perAgent: candidates per agent and judge round (AGENT_MAP_PER_AGENT, default 6).
export async function buildMap({ rescore = false, ai = true, session = false, fill = false, offline = false, limits = {}, prefer = [], probeEndpoints = true, auditSellers = true, bazaar = true, erc8004 = true, maxTopics = 600, model, log = say,
  discovery = process.env.AGENT_MAP_DISCOVERY !== "off", explore = Number(process.env.AGENT_MAP_EXPLORE ?? 0.2), perAgent = Number(process.env.AGENT_MAP_PER_AGENT ?? 6), saveSeed = false } = {}) {
  fs.mkdirSync(cache(""), { recursive: true });
  let index;
  if (rescore) index = JSON.parse(fs.readFileSync(cache("agent-index-latest.json")));
  else {
    index = await buildIndex({ maxTopics, probeEndpoints, auditSellers, bazaar, erc8004, log });
    fs.writeFileSync(cache("agent-index-latest.json"), JSON.stringify(index));
  }
  let map = scoreIndex(index);
  if (ai) {
    // The model sees the first scoring (emoji and reasons) to explain them; demos are not worth a call.
    // session: answers written into data/session-*.json by hand (no API call), see lib/agent-classify.mjs.
    const live = map.agents.filter(a => !a.demo);
    const opts = { log, ...(model ? { model } : {}) };
    let { classes, stats } = session ? sessionClasses(live) : await classifyAgents(live, { ...opts, offline, limit: limits.agents });
    if (session && fill && stats.missing) {
      const r = await classifyAgents(live.filter(a => !classes.has(a.id)), { ...opts, offline, limit: limits.agents, prefer });
      for (const [id, c] of r.classes) classes.set(id, c);
      stats = { ...r.stats, cached: stats.cached + r.stats.cached };
    }
    log(`classify: ${JSON.stringify(stats)}`);
    // Keep the last good map rather than overwrite it with an unclassified one.
    if (stats.error) throw new Error(`classification stopped: ${stats.error}`);
    const usedModel = model ?? process.env.AGENT_MAP_MODEL ?? DEFAULT_MODEL;
    // Which models answered: session, seed and new answers can mix.
    const answered = [...new Set([...classes.values()].map(c => c.model).filter(Boolean))];
    const classify = { ...stats, model: answered.length ? answered.join(" + ") : usedModel };
    // Discovery: a model reads the whole catalogue and picks each agent's most promising partners
    // (lib/agent-classify.mjs discoverPartners). Same agent limit and offline rule as classification.
    let picks = null, discover = null;
    if (discovery) {
      const first = scoreIndex(index, { classes });
      const pool = matchable(first.agents, new Map(first.agents.map(a => [a.id, a])));
      const r = await discoverPartners(pool, { ...opts, offline: offline || (session && !fill), limit: limits.agents, prefer });
      picks = r.picks; discover = r.stats;
      log(`discover: ${JSON.stringify(discover)}`);
    }
    const shape = { classes, picks, explore, perAgent };
    map = scoreIndex(index, shape);
    map.classify = classify;
    const explored = map.explored;
    const key = (p) => `${p.a}|${p.b}`;
    const rejectedVerdict = (v) => !(v.dirs ?? [v]).some(d => d.fit >= MIN_FIT && (d.confidence ?? 1) >= MIN_CONFIDENCE);
    // Judge in rounds. Each agent's own share of the pair table (lib/agent-score.mjs pairTable) skips pairs the
    // model has already rejected, so an agent whose first candidates were all rejected gets its next ones in the
    // next round, until nothing new is rejected or the build's model limit is spent. Cached judgements are free and
    // are used even offline (over the daily budget). Exploration pairs are drawn once per build.
    const judged = new Map(), skip = new Set();
    const js = { cached: 0, asked: 0, failed: 0, costUsd: 0, missing: 0, rounds: 0, unverified: 0 };
    let left = limits.pairs ?? Infinity;
    for (let round = 0; round < 4; round++) {
      if (round) { map = scoreIndex(index, { ...shape, skip, extra: explored }); map.classify = classify; }
      const byId = new Map(map.agents.map(a => [a.id, a]));
      let todo = map.pairs.filter(p => !judged.has(key(p)));
      if (!todo.length) break;
      js.rounds++;
      if (session) {
        const s = sessionPairs(todo, byId);
        for (const [k, v] of s.judged) judged.set(k, v);
        js.cached += s.stats.cached;
        todo = todo.filter(p => !judged.has(key(p)));
      }
      if (todo.length && (!session || fill)) {
        const r = await judgePairs(todo, byId, { ...opts, limit: offline ? 0 : left, prefer, judged });
        for (const [k, v] of r.judged) judged.set(k, v);
        Object.assign(js, { cached: js.cached + r.stats.cached, asked: js.asked + r.stats.asked, failed: js.failed + r.stats.failed,
          unverified: js.unverified + (r.stats.unverified ?? 0),
          costUsd: +(js.costUsd + (r.stats.costUsd ?? 0)).toFixed(5), missing: r.stats.missing, ...(r.stats.error && { error: r.stats.error }) });
        left -= r.stats.asked + r.stats.failed;
        if (r.stats.error) break;
      } else js.missing = todo.length;
      const before = skip.size;
      for (const [k, v] of judged) if (rejectedVerdict(v)) skip.add(k);
      if (skip.size === before) break;
    }
    log(`judge: ${JSON.stringify(js)}`);
    if (js.error) throw new Error(`pair judgement stopped: ${js.error}`);
    if (judged.size) {
      const { pairs, rejected } = applyJudgement(map.pairs, judged, { byId: new Map(map.agents.map(a => [a.id, a])) });
      map.pairs = pairs; map.rejectedPairs = rejected;
      map.summary.pairs = pairs.length; map.summary.rejectedPairs = rejected.length;
    }
    map.judge = js;
    // --save-seed: this build's answers become data/seed-*.json, and the whole map data/agent-map-full.json.gz for the
    // local page (market-ui.mjs) of a fresh clone.
    if (saveSeed) {
      const seed = seedOf(classes, judged);
      for (const k of ["classes", "pairs"]) fs.writeFileSync(new URL(`./data/seed-${k}.json`, import.meta.url), JSON.stringify(seed[k]));
    }
    if (discover) map.discover = discover;
    map.minFit = MIN_FIT; map.minConfidence = MIN_CONFIDENCE;
    delete map.explored;
  }
  fs.writeFileSync(cache("agent-map-latest.json"), JSON.stringify(map));
  // What matchmaker-agent.mjs needs, small enough to commit and ship in the image (the .cache is not).
  if (!OUT()) fs.mkdirSync(new URL("./data/", import.meta.url), { recursive: true });
  fs.writeFileSync(OUT() ? `${OUT()}/agent-map.json` : new URL("./data/agent-map.json", import.meta.url), JSON.stringify(snapshotOf(map)));
  fs.writeFileSync(cache(`agent-map-${map.generatedAt.slice(0, 10)}.json`), JSON.stringify(map));
  if (saveSeed) fs.writeFileSync(new URL("./data/agent-map-full.json.gz", import.meta.url), zlib.gzipSync(JSON.stringify(map)));
  return map;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const map = await buildMap({ model: arg("model"), rescore: has("rescore"), session: has("session") || has("fill"), fill: has("fill"), ai: !has("no-ai"), probeEndpoints: !has("no-probe"), auditSellers: !has("no-audit"), bazaar: !has("no-bazaar"), erc8004: !has("no-erc8004"), maxTopics: Number(arg("max-topics", 600)),
    ...(has("no-discovery") && { discovery: false }), ...(arg("explore") != null && { explore: Number(arg("explore")) }), ...(arg("per-agent") != null && { perAgent: Number(arg("per-agent")) }), saveSeed: has("save-seed") });
  if (has("json")) { console.log(JSON.stringify(map, null, 2)); process.exit(0); }

  const s = map.summary, pad = (x, n) => String(x ?? "").slice(0, n).padEnd(n);
  console.log(`\n${s.agents} agents  tiers ${JSON.stringify(s.byTier)}  channels ${JSON.stringify(s.byChannel)}  classified ${s.classified}`);
  for (const n of map.notes ?? []) console.log(`note: ${n}`);

  const show = (title, list, n) => {
    if (!list.length) return;
    console.log(`\n${title} (${list.length})`);
    for (const a of list.slice(0, n))
      console.log(`  ${a.emoji.icon} ${pad(a.name, 30)} ${pad(a.net ?? a.channel, 7)} risk ${String(a.risk.score).padStart(3)} value ${String(a.value.score).padStart(3)}  ${a.ai?.verdict || `${a.emoji.label}: ${[...a.value.reasons, ...a.risk.reasons].slice(0, 2).map(r => r.why).join("; ")}`}`);
  };
  const tier = (t) => map.agents.filter(a => a.tier === t);
  show("ENGAGE: low risk, evidence of a real counterparty", tier("engage"), 30);
  show("OBSERVE: low risk, little evidence yet", tier("observe"), 30);
  show("CAUTION: contact may cost us", tier("caution"), 15);
  show("AVOID: likely to cost money or time for nothing", tier("avoid").sort((x, y) => y.risk.score - x.risk.score), 15);
  console.log(`\ntest/demo agents: ${tier("test").length} (not listed)`);

  console.log(`\nBEST PAIRS: who fits whom (${map.pairs.length}, ⇄ = each could pay the other)`);
  for (const p of map.pairs.slice(0, 25)) {
    console.log(`  ${String(p.score).padStart(3)} ${p.mutual ? "⇄" : " "} ${p.aName}  +  ${p.bName}`);
    if (p.fitWhy) console.log(`        model (fit ${p.fit}): ${p.fitWhy}`);
    for (const d of p.directions) console.log(`        ${d.why[0]}`);
  }
  console.log(`\nsaved: scripts/.cache/agent-map-latest.json   view: node market-ui.mjs, then http://localhost:8787/map`);
}
