// Map of Hedera agents: who they are, how they behave, what contacting them would cost, and who could help whom.
//   node agent-map.mjs                  # fetch everything (broker, HCS-10 crawl, mirror node, endpoint probes),
//                                       # classify with a model (cached), then score
//   node agent-map.mjs --rescore        # score the last fetched index again (model only for uncached agents)
//   node agent-map.mjs --no-ai          # keyword categories only, no model calls
//   node agent-map.mjs --model claude-opus-5-5   # any model id; claude-* goes to the Anthropic API directly
//   node agent-map.mjs --no-probe       # skip the GET on HTTP endpoints (and the x402 audit)
//   node agent-map.mjs --no-audit       # probe, but skip the x402 seller audit (lib/x402-audit.mjs)
//   node agent-map.mjs --no-bazaar      # skip x402 sellers from the facilitators' Bazaar (lib/bazaar.mjs)
//   node agent-map.mjs --max-topics 600 --json
// Writes scripts/.cache/agent-index-latest.json (raw) and agent-map-latest.json plus a dated copy (scored).
// View it at http://localhost:8787/map (node market-ui.mjs).
// Read-only towards agents and the ledger: no keys, no transactions, no messages. The model step sends public
// registry descriptions to OpenRouter (OPEN_ROUTER_API_KEY, AGENT_MAP_MODEL).
// Sources (HOL registry broker, HCS-10 crawl, Blocky402 Bazaar) and scoring: lib/agent-index.mjs, lib/agent-classify.mjs, lib/agent-score.mjs.
import fs from "fs";
import { buildIndex } from "./lib/agent-index.mjs";
import { scoreIndex, applyJudgement } from "./lib/agent-score.mjs";
import { classifyAgents, judgePairs, sessionClasses, sessionPairs, DEFAULT_MODEL, SESSION_MODEL } from "./lib/agent-classify.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const has = (k) => process.argv.includes(`--${k}`);
const cache = (f) => new URL(`./.cache/${f}`, import.meta.url);
const say = (m) => process.stderr.write(`  ${m}\n`);
fs.mkdirSync(cache(""), { recursive: true });

// Slim copy of the map for the matchmaker's replies (lib/matchmaker.mjs reads only these fields).
export function snapshotOf(map) {
  const pick = (o, keys) => Object.fromEntries(keys.filter(k => o?.[k] !== undefined).map(k => [k, o[k]]));
  return {
    generatedAt: map.generatedAt, classify: map.classify?.model,
    agents: map.agents.filter(a => !a.demo).map(a => ({
      ...pick(a, ["id", "uaid", "name", "net", "account", "inbound", "endpoint", "channel", "copies", "x402", "priceUsd", "demo", "ours", "tier", "emoji"]),
      bio: a.bio ?? "",
      behaviour: a.behaviour ? pick(a.behaviour, ["received", "answered", "answerSec", "waiting"]) : null,
      ...(a.audit && { audit: a.audit.findings.map(f => pick(f, ["id", "severity", "fix"])) }),
      ai: a.ai ? pick(a.ai, ["real", "summary", "offers"]) : null,
      risk: { score: a.risk.score, reasons: a.risk.reasons.map(r => ({ why: r.why })) },
      value: { score: a.value.score },
    })),
    pairs: map.pairs.map(p => pick(p, ["a", "b", "score", "mutual", "fitWhy"])),
  };
}

export async function buildMap({ rescore = false, ai = true, session = false, probeEndpoints = true, auditSellers = true, bazaar = true, maxTopics = 600, model, log = say } = {}) {
  let index;
  if (rescore) index = JSON.parse(fs.readFileSync(cache("agent-index-latest.json")));
  else {
    index = await buildIndex({ maxTopics, probeEndpoints, auditSellers, bazaar, log });
    fs.writeFileSync(cache("agent-index-latest.json"), JSON.stringify(index));
  }
  let map = scoreIndex(index);
  if (ai) {
    // The model sees the first scoring (emoji and reasons) to explain them; demos are not worth a call.
    // session: answers written into data/session-*.json by hand (no API call), see lib/agent-classify.mjs.
    const live = map.agents.filter(a => !a.demo);
    const { classes, stats } = session ? sessionClasses(live) : await classifyAgents(live, { log, ...(model ? { model } : {}) });
    log(`classify: ${JSON.stringify(stats)}`);
    // Keep the last good map rather than overwrite it with an unclassified one.
    if (stats.error) throw new Error(`classification stopped: ${stats.error}`);
    map = scoreIndex(index, { classes });
    map.classify = { ...stats, model: session ? SESSION_MODEL : model ?? process.env.AGENT_MAP_MODEL ?? DEFAULT_MODEL };
    const byId = new Map(map.agents.map(a => [a.id, a]));
    const { judged, stats: js } = session ? sessionPairs(map.pairs) : await judgePairs(map.pairs, byId, { log, ...(model ? { model } : {}) });
    log(`judge: ${JSON.stringify(js)}`);
    if (js.error) throw new Error(`pair judgement stopped: ${js.error}`);
    if (judged.size) {
      const { pairs, rejected } = applyJudgement(map.pairs, judged);
      map.pairs = pairs; map.rejectedPairs = rejected;
      map.summary.pairs = pairs.length; map.summary.rejectedPairs = rejected.length;
    }
    map.judge = js;
  }
  fs.writeFileSync(cache("agent-map-latest.json"), JSON.stringify(map));
  // What matchmaker-agent.mjs needs, small enough to commit and ship in the image (the .cache is not).
  fs.mkdirSync(new URL("./data/", import.meta.url), { recursive: true });
  fs.writeFileSync(new URL("./data/agent-map.json", import.meta.url), JSON.stringify(snapshotOf(map)));
  fs.writeFileSync(cache(`agent-map-${map.generatedAt.slice(0, 10)}.json`), JSON.stringify(map));
  return map;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const map = await buildMap({ model: arg("model"), rescore: has("rescore"), session: has("session"), ai: !has("no-ai"), probeEndpoints: !has("no-probe"), auditSellers: !has("no-audit"), bazaar: !has("no-bazaar"), maxTopics: Number(arg("max-topics", 600)) });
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
