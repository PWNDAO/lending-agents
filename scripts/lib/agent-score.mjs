// Agent map, step 2: score the records from lib/agent-index.mjs. Pure functions, no network.
//
// risk  (0-100): how likely contacting the agent costs us money or time for nothing:
//                fees to write to it, no answer, nothing listening, dormant, test traffic.
// value (0-100): evidence it is a real counterparty: it pays or is paid by agents, answers, holds funds, is alive.
// tier:  test | avoid | caution | engage | observe
// emoji: one icon with the facts that chose it.
// Every point carries its reason, so a score can always be explained.

const DAY = 86400e3;
const days = (iso, now) => (iso ? Math.floor((now - Date.parse(iso)) / DAY) : null);
const cap = (n) => Math.max(0, Math.min(100, Math.round(n)));
const fmtSec = (s) => (s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)} min` : s < 2 * 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`);

export const RISK = { caution: 25, avoid: 50 };

// The most recent sign of life we can date: a transaction, an HCS-10 request, or (for HTTP agents) nothing.
export function lastActive(a) {
  return [a.facts?.lastTx, a.behaviour?.lastSeen].filter(Boolean).sort().at(-1) ?? null;
}

// Facts that make the agent impossible to contact, or null when it can be contacted.
export function unreachable(a) {
  if (a.channel === "none") return "no inbound topic and no endpoint";
  if (a.channel === "hcs-10") {
    if (a.facts?.inboundDeleted) return "its inbound topic is deleted";
    if (a.facts?.inboundSubmitKey) return "its inbound topic has a submit key, so only allowed accounts can write to it";
    return null;
  }
  if (a.endpointKind === "local") return `its endpoint ${a.endpoint} only works on the owner's machine`;
  if (a.endpointKind === "invalid") return `its endpoint "${a.endpoint}" is not a URL`;
  if (a.probe && !a.probe.ok) return a.probe.status ? `its endpoint answers HTTP ${a.probe.status}` : `its endpoint does not answer (${a.probe.error})`;
  return null;
}

export function assess(a, now = Date.now()) {
  const risk = [], value = [];
  const R = (points, why) => risk.push({ points, why });
  const V = (points, why) => value.push({ points, why });
  const b = a.behaviour, f = a.facts ?? {};

  if (a.demo) R(40, "its name or traffic marks it as a test or demo agent");
  const dead = unreachable(a);
  if (dead) R(40, dead);
  else if (a.channel === "http" && a.endpointKind === "tunnel") R(15, "its endpoint is a temporary tunnel URL");

  // What one contact costs.
  const fee = f.inboundFeeHbar ?? 0;
  if (fee > 0) R(fee >= 1 ? 30 : fee >= 0.1 ? 20 : 10, `a connection request costs ${fee} HBAR (topic fee)`);
  if (f.inboundFeeTokens?.length) R(20, `a connection request costs tokens (${f.inboundFeeTokens.map(t => `${t.amount} of ${t.token}`).join(", ")})`);
  if (a.priceUsd > 0) R(a.priceUsd >= 0.1 ? 15 : 5, `each call costs $${a.priceUsd} (x402)`);

  // Does it answer?
  if (b?.received > 0 && b.answered === 0) R(Math.min(30, 10 * b.received), `ignored all ${b.received} connection request${b.received > 1 ? "s" : ""} it got`);
  else if (b?.received >= 2 && b.answered / b.received < 0.5) R(10, `answered only ${b.answered} of ${b.received} connection requests`);
  if (b?.answerSec > DAY / 1000) R(10, `its answers take ${fmtSec(b.answerSec)}`);

  // Is it alive?
  const last = lastActive(a), idle = days(last, now);
  if (idle != null && idle > 90) R(20, `last activity ${idle} days ago`);
  else if (idle != null && idle > 30) R(10, `last activity ${idle} days ago`);
  else if (idle == null && a.channel === "hcs-10") R(10, "no dated activity on the ledger");
  if (a.copies >= 3) R(10, `registered ${a.copies} times`);
  if (a.net === "mainnet" && f.balanceHbar != null && f.balanceHbar < 1) R(10, `holds ${f.balanceHbar.toFixed(2)} HBAR, too little to pay for anything`);
  const age = days(f.created, now);
  const ageText = age === 0 ? "less than a day old" : age === 1 ? "1 day old" : `${age} days old`;
  if (age != null && age < 7) R(5, `its account is ${ageText}`);
  // Testnet is not a risk in itself: most agents here are hackathon builds on testnet, and what matters is how they behave.
  if (a.ai && a.ai.real < 0.4 && !a.demo) R(15, `reads like a demo or placeholder, not a working service (model: ${a.ai.real})`);

  // Evidence of a real counterparty.
  // Payments between agents are a grey zone: many are an operator's own tests between its agents, which we can only
  // spot when they share an account. So they count per counterparty, not per payment, and stay small: +5 per agent,
  // at most +15. (Each used to give 30 and 20 points from the first payment.)
  const peers = (n, any) => Math.min(3, n ?? (any ? 1 : 0));
  const payees = peers(b?.payeeAgents, b?.paidAgents), payers = peers(b?.payerAgents, b?.paidByAgents);
  const plural = (n, w) => `${n} ${w}${n > 1 ? "s" : ""}`;
  if (payees) V(5 * payees, `paid ${plural(b.payeeAgents ?? 1, "other agent")} (${plural(b.paidAgents, "payment")}, ${+b.paidAgentsHbar.toFixed(2)} HBAR)`);
  if (payers) V(5 * payers, `paid by ${plural(b.payerAgents ?? 1, "other agent")} (${plural(b.paidByAgents, "payment")})`);
  if (b?.paidOthers && !b.paidAgents) V(5, `paid ${plural(b.payees, "other account")}`);
  if (b?.answered) V(15, `answered ${b.answered} of ${b.received} connection requests${b.answerSec != null ? `, median ${fmtSec(b.answerSec)}` : ""}`);
  if (b?.sent) V(10, `opened ${b.sent} conversations itself`);
  if (b?.messagesSent) V(5, `sent ${b.messagesSent} messages in conversations`);
  if (f.balanceHbar >= 100) V(10, `holds ${Math.round(f.balanceHbar)} HBAR`);
  else if (f.balanceHbar >= 10) V(5, `holds ${Math.round(f.balanceHbar)} HBAR`);
  // ERC-8004 feedback (lib/erc8004.mjs reputationOf): who rated it, not the values, whose meaning depends on the tags.
  const rep = a.erc8004?.reputation;
  if (rep?.clients) {
    const on = rep.tags.length ? ` (${rep.tags.join(", ")})` : "";
    if (rep.knownClients) V(rep.knownClients >= 3 ? 20 : 10, `rated on ERC-8004 by ${rep.knownClients} other registered agent${rep.knownClients > 1 ? "s" : ""}${on}`);
    else V(rep.clients >= 3 ? 10 : 5, `has ERC-8004 feedback from ${rep.clients} client${rep.clients > 1 ? "s" : ""}${on}`);
  }
  if (rep?.negativeClients) R(rep.negativeClients >= 2 ? 15 : 8, `${rep.negativeClients} ERC-8004 client${rep.negativeClients > 1 ? "s" : ""} reported a problem${rep.badTags?.length ? ` (${rep.badTags.join(", ")})` : ""}`);
  // ERC-8004 validations (lib/erc8004.mjs validationOf): independent validators only; the owner's own don't count.
  const val = a.erc8004?.validation;
  if (val?.passedBy) V(val.passedBy >= 2 ? 15 : 10, `passed ERC-8004 validation by ${val.passedBy} validator${val.passedBy > 1 ? "s" : ""}${val.tags?.length ? ` (${val.tags.join(", ")})` : ""}`);
  if (val?.failedBy) R(val.failedBy >= 2 ? 15 : 8, `${val.failedBy} ERC-8004 validator${val.failedBy > 1 ? "s" : ""} scored it under 50 of 100${val.tags?.length ? ` (${val.tags.join(", ")})` : ""}`);
  if (rep?.revoked) R(5, `${rep.revoked} ERC-8004 feedback entr${rep.revoked > 1 ? "ies were" : "y was"} revoked`);
  if (a.probe?.ok) V(a.probe.status === 402 ? 15 : 10, a.probe.status === 402 ? "its endpoint asks for payment (HTTP 402): a live paid service" : `its endpoint answers (HTTP ${a.probe.status}, ${a.probe.ms} ms)`);
  if (a.priceUsd != null) V(5, "publishes its prices");
  if (age != null && age > 180) V(5, `its account is ${ageText}`);
  if (idle != null && idle <= 7) V(10, `active in the last week`);

  const riskScore = cap(risk.reduce((s, r) => s + r.points, 0));
  // Value has no ceiling: a 100 cap hid how far ahead of the threshold an agent is. Risk stays 0-100.
  const valueScore = Math.max(0, Math.round(value.reduce((s, r) => s + r.points, 0)));
  // A listing the model reads as a placeholder is never worth contacting first, whatever its activity.
  const placeholder = a.ai && a.ai.real < 0.4;
  const tier = a.demo ? "test" : riskScore >= RISK.avoid ? "avoid" : riskScore >= RISK.caution ? "caution" : valueScore >= 30 && !placeholder ? "engage" : "observe";
  const byPoints = (x, y) => y.points - x.points;
  return {
    risk: { score: riskScore, level: riskScore >= RISK.avoid ? "high" : riskScore >= RISK.caution ? "medium" : "low", reasons: risk.sort(byPoints) },
    value: { score: valueScore, reasons: value.sort(byPoints) },
    tier,
    emoji: emojiOf(a, { dead, idle, age, fee }),
  };
}

// First rule that matches wins; the order puts what matters most to us first.
export const EMOJI = [
  ["🏠", "our own agent", (a) => a.ours],
  ["🧪", "test or demo agent", (a) => a.demo],
  ["👻", "cannot be contacted", (a, x) => x.dead],
  ["💸", "contact is expensive", (a, x) => x.fee >= 0.1 || a.priceUsd >= 0.1],
  ["🔇", "ignores connection requests", (a) => a.behaviour?.received > 0 && !a.behaviour.answered],
  ["💤", "dormant", (a, x) => x.idle != null && x.idle > 90],
  ["🛒", "buyer: pays other agents", (a) => a.behaviour?.paidAgents > 0],
  ["🏪", "seller with paying agent customers", (a) => a.behaviour?.paidByAgents > 0],
  ["🤝", "answers and talks", (a) => a.behaviour?.answered > 0],
  ["📣", "reaches out to other agents", (a) => a.behaviour?.sent > 0],
  ["🌱", "new", (a, x) => x.age != null && x.age < 30],
  ["🔌", "reachable over HTTP, no history on the ledger", (a) => a.probe?.ok],
  ["❓", "too little data to judge", () => true],
];

function emojiOf(a, x) {
  const [icon, label] = EMOJI.find(([, , test]) => test(a, x));
  return { icon, label };
}

// ---- matching: who could help whom
// Categories an agent working in a field typically buys. Agents describe what they offer, rarely what they want,
// so without a model classification this table turns an offer into a likely need.
export const NEEDS = {
  lending: ["credit", "market-data", "risk", "payments"],
  credit: ["market-data", "risk"],
  trading: ["market-data", "risk", "lending"],
  yield: ["market-data", "risk", "lending"],
  "market-data": [],
  risk: ["market-data"],
  payments: ["risk"],
  coordination: ["market-data", "risk", "credit", "trading", "yield", "lending", "payments"],
};

// "hedera" only says where an agent runs, not what it does, so it never counts as a match.
const overlap = (x = [], y = []) => x.filter(c => c !== "hedera" && y.includes(c));
// With a model classification (a.ai, lib/agent-classify.mjs) its categories replace the keyword ones.
export const offersOf = (a) => (a.ai?.offers?.length ? a.ai.offers : a.offers ?? []);

// Why `buyer` could pay `seller`, with points; empty when nothing suggests it.
export function demandFor(buyer, seller, byId) {
  const why = [];
  const sells = offersOf(seller);
  const what = seller.ai?.summary ? ` (${seller.ai.summary})` : "";
  if (buyer.ai) {
    const need = overlap(buyer.ai.needs, sells);
    if (need.length) why.push({ points: 35, why: `${buyer.name} would pay for ${need.join(", ")}${buyer.ai.buys ? ` ("${buyer.ai.buys}")` : ""}; ${seller.name} offers it${what}` });
  } else {
    const said = overlap(buyer.wants, sells);
    if (said.length) why.push({ points: 40, why: `${buyer.name} says it looks for ${said.join(", ")}; ${seller.name} offers it` });
    const needs = [...new Set(offersOf(buyer).flatMap(c => NEEDS[c] ?? []))];
    const fit = overlap(needs, sells).filter(c => !offersOf(buyer).includes(c));
    if (fit.length) why.push({ points: 20, why: `${buyer.name} works in ${overlap(offersOf(buyer), Object.keys(NEEDS)).join(", ")}, which uses ${fit.join(", ")} that ${seller.name} offers` });
  }
  // Payments between our own agents are internal transfers, not purchases.
  const bought = (buyer.behaviour?.paidAgentIds ?? []).map(id => byId.get(id)).filter(s => s && !(s.ours && buyer.ours));
  const again = overlap([...new Set(bought.flatMap(offersOf))], sells);
  if (again.length && !bought.includes(seller)) why.push({ points: 30, why: `${buyer.name} already paid agents for ${again.join(", ")}; ${seller.name} is another supplier` });
  if (why.length && buyer.prospect?.id === "spender") why.push({ points: 10, why: `${buyer.name} describes itself as paying other agents` });
  // No points for being a PWN prospect: whether a pair involves our own agents must not change its score.
  return why;
}

const canTalk = (a, b) => a.channel === "http" || b.channel === "http" || !a.net || !b.net || a.net === b.net;

// Hard limits on who can be introduced at all: demos and the avoid tier (dead, or costly to contact), pairs of our own
// agents, pairs on different networks with no HTTP side, and pairs already in contact (they need no introduction).
// Everything else (a new account, no reputation yet, caution tier) is a soft limit that ranking weighs, not a filter.
export const matchable = (agents, assessed) => agents.filter(a => !a.demo && !["avoid", "test"].includes(assessed.get(a.id).tier));
const knownPairs = (links) => new Set(links.filter(p => p.payments || p.connections).map(p => [p.a, p.b].sort().join("|")));
const allowed = (buyer, seller, known) => seller !== buyer && !(buyer.ours && seller.ours) && canTalk(buyer, seller) && !known.has([buyer.id, seller.id].sort().join("|"));

// Where a model's discovery step (lib/agent-classify.mjs discoverPartners) picked a partner: buyer -> seller.
// A "customer" pick means the picked agent would pay the focus; "supplier" and "partner" mean the focus benefits.
function discoveryReasons(picks, byId) {
  const out = new Map();
  for (const [focus, list] of picks ?? []) list.forEach((p, rank) => {
    const [buyer, seller] = p.role === "customer" ? [p.id, focus] : [focus, p.id];
    if (!byId.has(buyer) || !byId.has(seller)) return;
    const k = `${buyer}>${seller}`;
    if (!out.has(k)) out.set(k, { points: 45 - 2 * Math.min(rank, 7), why: `discovery: ${byId.get(buyer).name} could use ${byId.get(seller).name}${p.why ? ` (${p.why})` : ""}` });
  });
  return out;
}

// Text match between what the buyer needs or seeks and what the seller offers, item by item (profile items from
// lib/agent-classify.mjs). Deterministic and free: at a few hundred agents this does what embeddings would, and the
// benchmark showed the model's discovery step missing stated needs ("live Uniswap v3 price data" -> Uniswap Price).
const STOP = new Set("a an and any are as at be by for from in into is it its of on or other others the their them to via with without per agent agents service services data api x402 hedera based own using can".split(" "));
const words = (t) => new Set(String(t ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter(w => w.length > 2 && !STOP.has(w)).map(w => w.replace(/s$/, "")));
export function textMatch(buyer, seller) {
  const wants = [...(buyer.ai?.profile?.needs ?? []), ...(buyer.ai?.profile?.seeks ?? [])].filter(x => x.confidence >= 0.4);
  const offers = seller.ai?.profile?.offers ?? [];
  let best = null;
  for (const w of wants) {
    const ww = words(w.what);
    for (const o of offers) {
      const ow = words(o.what), shared = [...ww].filter(x => ow.has(x));
      const ratio = shared.length / Math.max(1, Math.min(ww.size, ow.size));
      if (shared.length >= 2 && ratio >= 0.5 && (!best || ratio > best.ratio)) best = { ratio, need: w.what, offer: o.what };
    }
  }
  return best ? { points: 40, why: `text: ${buyer.name} needs "${best.need}"; ${seller.name} offers "${best.offer}"` } : null;
}

// Every buyer -> seller candidate with a reason, scored. assessed: Map id -> assess() result.
// links: pairs from the crawl; pairs that already talk or pay each other need no introduction and are left out.
// picks: Map focus id -> discovery picks. Each candidate lists its sources ("rules", "text", "discovery").
export function candidates(agents, assessed, links = [], { picks = null } = {}) {
  const byId = new Map(agents.map(a => [a.id, a]));
  const known = knownPairs(links);
  const ok = matchable(agents, assessed), okIds = new Set(ok.map(a => a.id));
  const found = discoveryReasons(picks, byId);
  const out = [];
  const add = (buyer, seller, why, sources) => {
    const ab = assessed.get(buyer.id), as = assessed.get(seller.id);
    if (seller.behaviour?.answered || seller.probe?.ok) why.push({ points: 10, why: `${seller.name} is reachable and answers` });
    if (buyer.behaviour?.paidAgents || buyer.facts?.balanceHbar >= 10) why.push({ points: 10, why: `${buyer.name} has funds or a payment history` });
    const penalty = Math.round((ab.risk.score + as.risk.score) / 5);
    const score = cap(why.reduce((s, w) => s + w.points, 0) - penalty);
    // A text match or discovery pick stays a candidate even when risk would push its score to zero: the judge decides.
    if (score > 0 || sources.some(x => x !== "rules")) out.push({ buyer: buyer.id, seller: seller.id, buyerName: buyer.name, sellerName: seller.name, score: Math.max(1, score), penalty, sources, why: why.sort((x, y) => y.points - x.points) });
  };
  for (const buyer of ok) for (const seller of ok) {
    if (!allowed(buyer, seller, known)) continue;
    const why = demandFor(buyer, seller, byId), sources = [];
    if (why.length) sources.push("rules");
    const t = textMatch(buyer, seller);
    if (t) { why.push(t); sources.push("text"); }
    const d = found.get(`${buyer.id}>${seller.id}`);
    if (d) { why.push(d); sources.push("discovery"); }
    if (sources.length) add(buyer, seller, why, sources);
  }
  return out.filter(c => okIds.has(c.buyer)).sort((x, y) => y.score - x.score);
}

// Exploration: pairs no source proposed, so the judge also sees what the rules and discovery miss.
// Deterministic for a seed (the build date), so a benchmark can repeat a run.
export function explorePairs(agents, assessed, links, taken, n, seed = "") {
  if (n <= 0) return [];
  const ok = matchable(agents, assessed), known = knownPairs(links);
  let h = 2166136261; for (const ch of String(seed)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const rand = () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909)) >>> 0) / 4294967296;
  const out = [], seen = new Set(taken);
  for (let tries = 0; out.length < n && tries < n * 50; tries++) {
    const a = ok[Math.floor(rand() * ok.length)], b = ok[Math.floor(rand() * ok.length)];
    if (!a || !b || !allowed(a, b, known)) continue;
    const k = [a.id, b.id].sort().join("|");
    if (seen.has(k)) continue;
    seen.add(k);
    const [x, y] = [a, b].sort((p, q) => (p.id < q.id ? -1 : 1));
    out.push({ a: x.id, b: y.id, aName: x.name, bName: y.name, score: 0, mutual: false, explore: true,
      directions: [{ buyer: x.id, seller: y.id, score: 0, sources: ["explore"], why: ["exploration: no rule or discovery reason"] }] });
  }
  return out;
}

// Best sellers per buyer: at most `perBuyer` each, `top` overall.
export function findMatches(agents, assessed, { perBuyer = 3, top = 50 } = {}, links = []) {
  const seen = new Map();
  return candidates(agents, assessed, links).filter(m => {
    const n = seen.get(m.buyer) ?? 0; seen.set(m.buyer, n + 1); return n < perBuyer;
  }).slice(0, top);
}

// Who fits whom: candidates folded into unordered pairs. A pair where each side could pay the other
// (mutual) gets a third of the weaker direction on top of the stronger one.
// The table is the best `top` pairs overall plus each agent's own best `perAgent` (as buyer or seller): a global
// cut alone drops an agent whose partners all have better pairs elsewhere, and its paid /v1/match comes back empty.
// skip: "a|b" keys the model has rejected; they do not use up an agent's share, so its next candidates get a turn.
export function pairTable(cands, { top = 150, perAgent = 4, skip = new Set(), extra = [] } = {}) {
  const byPair = new Map();
  for (const c of cands) {
    const [a, b] = [c.buyer, c.seller].sort(), k = `${a}|${b}`;
    if (!byPair.has(k)) byPair.set(k, { a, b, dirs: [] });
    byPair.get(k).dirs.push(c);
  }
  const all = [...byPair.values()].map(p => {
    const d = p.dirs.sort((x, y) => y.score - x.score);
    const mutual = d.length === 2;
    const score = cap(d[0].score + (mutual ? d[1].score / 3 : 0));
    const names = { [d[0].buyer]: d[0].buyerName, [d[0].seller]: d[0].sellerName };
    return {
      a: p.a, b: p.b, aName: names[p.a], bName: names[p.b], score, mutual,
      directions: d.map(x => ({ buyer: x.buyer, seller: x.seller, score: x.score, sources: x.sources ?? ["rules"], why: x.why.map(w => w.why) })),
    };
  }).sort((x, y) => y.score - x.score);
  const keep = new Set(all.slice(0, top)), per = new Map();
  for (const p of all) for (const id of [p.a, p.b]) {
    if (skip.has(`${p.a}|${p.b}`)) continue;
    const n = per.get(id) ?? 0;
    if (n < perAgent) { keep.add(p); per.set(id, n + 1); }
  }
  // extra: exploration pairs (explorePairs), judged like any other but outside the ranking.
  const have = new Set(all.map(p => `${p.a}|${p.b}`));
  return [...all.filter(p => keep.has(p)), ...extra.filter(p => !have.has(`${p.a}|${p.b}`) && !skip.has(`${p.a}|${p.b}`))];
}

// Fold the model's pair judgement (lib/agent-classify.mjs judgePairs) into the ranking.
// A direction is kept when its fit is at least MIN_FIT and its confidence at least MIN_CONFIDENCE; a pair is kept when
// one of its directions is. The score separates business relevance from transaction readiness:
//   relevance = best kept direction's fit x (0.7 + 0.3 x confidence)
//   readiness = how ready both sides are to deal (readinessOf), 0.4-1
//   score     = 100 x relevance x (0.6 + 0.4 x readiness) x diversity
// diversity is a soft penalty for agents already in many kept pairs, so one popular supplier does not fill every
// agent's list; a highly relevant supplier still ranks first. A pair the model has not judged yet (each build judges a
// limited number) is kept at half its rule score, marked fit: null, and waits for the next build. Pairs under the
// thresholds are kept apart as rejected: the model's reason is usually why they would not work. Returns { pairs, rejected }.
export const MIN_FIT = Number(process.env.AGENT_MAP_MIN_FIT ?? 0.35);
export const MIN_CONFIDENCE = Number(process.env.AGENT_MAP_MIN_CONFIDENCE ?? 0.35);

// Unknown is not negative: a new account, no dated activity or a repeated listing say little about whether an agent
// will deal. What lowers readiness is evidence against it: ignored requests, fees, bad feedback, a dead endpoint.
const UNKNOWN = /no dated activity|days? old|less than a day old|registered \d+ times/;
export function readinessOf(a) {
  const against = (a?.risk?.reasons ?? []).filter(r => !UNKNOWN.test(r.why)).reduce((s, r) => s + r.points, 0);
  return Math.max(0.4, Math.min(1, 1 - against / 120));
}

export function applyJudgement(pairs, judged, { byId = new Map(), minFit = MIN_FIT, minConfidence = MIN_CONFIDENCE, diversity = 0.15 } = {}) {
  const keeps = (d) => d.fit >= minFit && d.confidence >= minConfidence;
  const all = pairs.map(p => {
    const j = judged.get(`${p.a}|${p.b}`);
    if (!j) return { ...p, ruleScore: p.score, fit: null, score: cap(p.score * 0.5) };
    // Judgements from before per-direction answers (no dirs) count as one direction, confident enough.
    const dirs = j.dirs ?? [{ buyer: p.directions[0].buyer, seller: p.directions[0].seller, fit: j.fit, confidence: Math.max(minConfidence, j.confidence ?? 0.5), why: j.why }];
    const kept = dirs.filter(keeps), best = kept[0] ?? dirs[0];
    const relevance = kept.length ? best.fit * (0.7 + 0.3 * best.confidence) : 0;
    const readiness = +Math.sqrt(readinessOf(byId.get(p.a)) * readinessOf(byId.get(p.b))).toFixed(3);
    return { ...p, ruleScore: p.score, fit: best.fit, confidence: best.confidence, fitWhy: best.why, dirs, mutual: kept.length === 2,
      keep: kept.length > 0, relevance: +relevance.toFixed(3), readiness, score: cap(100 * relevance * (0.6 + 0.4 * readiness)), model: j.model };
  });
  const keptPairs = all.filter(p => p.fit === null || p.keep);
  const count = new Map();
  for (const p of keptPairs) if (p.fit !== null) for (const id of [p.a, p.b]) count.set(id, (count.get(id) ?? 0) + 1);
  const crowd = (id) => Math.log(1 + Math.max(0, (count.get(id) ?? 0) - 5));
  for (const p of keptPairs) if (p.fit !== null) { p.diversity = +(1 / (1 + diversity * (crowd(p.a) + crowd(p.b)))).toFixed(3); p.score = cap(p.score * p.diversity); }
  const strip = ({ keep, ...p }) => p;
  return {
    pairs: keptPairs.sort((x, y) => y.score - x.score).map(strip),
    rejected: all.filter(p => p.fit !== null && !p.keep).map(strip),
  };
}

// One service registered several times shows up as several partners with the same name; callers list it once.
// Names, not endpoint hosts: hosting platforms serve many unrelated agents from one host.
export const serviceKey = (a) => String(a?.name ?? a?.id ?? "").toLowerCase().replace(/\s*\(.*\)$/, "").trim();

// Score a whole index from lib/agent-index.mjs. classes: optional Map id -> model classification.
// picks: discovery picks (Map focus id -> picks); explore: share of the judged table given to exploration pairs;
// perAgent: how many of its best candidates each agent sends to the judge per round.
// extra: exploration pairs from an earlier round of the same build (judged rounds keep the same ones).
export function scoreIndex(index, { now = Date.parse(index.generatedAt) || Date.now(), classes = null, skip, picks = null, explore = 0, perAgent = 4, seed = index.generatedAt, extra = null } = {}) {
  const records = index.agents.map(a => (classes?.has(a.id) ? { ...a, ai: classes.get(a.id) } : a));
  const assessed = new Map(records.map(a => [a.id, assess(a, now)]));
  const agents = records.map(a => ({ ...a, ...assessed.get(a.id) }));
  const cands = candidates(records, assessed, index.pairs ?? [], { picks });
  const matches = findMatches(records, assessed, {}, index.pairs ?? []);
  const ranked = pairTable(cands, { skip, perAgent });
  const taken = new Set([...cands.map(c => [c.buyer, c.seller].sort().join("|")), ...(skip ?? [])]);
  const explored = extra ?? (explore > 0 ? explorePairs(records, assessed, index.pairs ?? [], taken, Math.round(ranked.length * explore / (1 - explore)), seed) : []);
  const pairs = explored.length ? pairTable(cands, { skip, perAgent, extra: explored }) : ranked;
  const count = (k) => agents.reduce((m, a) => ((m[a[k]] = (m[a[k]] ?? 0) + 1), m), {});
  return {
    generatedAt: index.generatedAt, sources: index.sources, notes: index.notes,
    summary: { agents: agents.length, byTier: count("tier"), byChannel: count("channel"), candidates: cands.length, pairs: pairs.length, classified: agents.filter(a => a.ai).length },
    agents: agents.sort((x, y) => y.value.score - y.risk.score - (x.value.score - x.risk.score)),
    matches, pairs, explored,
    // Relationships that already exist (requests, conversations, payments), for the graph.
    links: (index.pairs ?? []).filter(p => records.some(a => a.id === p.a) && records.some(a => a.id === p.b)),
  };
}
