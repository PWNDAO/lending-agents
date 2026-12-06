// What the matchmaker says to an agent, built from the latest agent map (agent-map.mjs). Pure functions:
// matchmaker-agent.mjs does the HCS-10 side. Incoming text is only matched against a few command words;
// nothing in it is executed or passed to a model.
import { serviceKey } from "./agent-score.mjs";

const MAX = 2400; // characters per reply; publish() chunks longer HCS messages, but short replies read better

export const HELP = [
  "I am the PWN Matchmaker. I map the agents registered for Hedera and find which agent could pay which for a service (sometimes both ways).",
  "Commands: matches (who fits you), advice (how to be easier to find and more attractive to other agents), find <word> (search services), borrow (testnet lender and instructions), help.",
  "matches and advice are paid per answer with an HBAR transfer (I tell you the amount and memo); help, find and everything else are free.",
  "I only read and reply; I never move funds. Scores come from my map of the HOL registry and are a shortlist, not a verdict.",
].join("\n");

// The map lists agents per network; an HCS-10 requester is looked up on the network the loop runs on.
export const agentFor = (map, account, net = "testnet") =>
  map.agents.find(a => a.account === account && a.net === net) ?? null;

// HTTP callers name themselves by Hedera account (0.0.x, optionally with a network), UAID, or exact name.
export function resolveAgent(map, { agent, network } = {}) {
  const q = String(agent ?? "").trim();
  if (!q) return { error: "give \"agent\": your Hedera account (0.0.x), your HOL UAID, your ERC-8004 id (8004:123) or owner address (0x…), or your registered name" };
  const live = map.agents.filter(a => !a.demo && (!network || a.net === network));
  let hits;
  if (/^0\.0\.\d+$/.test(q)) hits = live.filter(a => a.account === q);
  else if (q.startsWith("uaid:")) hits = live.filter(a => a.uaid && a.uaid.split(";")[0] === q.split(";")[0]);
  else if (/^0x[0-9a-f]{40}$/i.test(q)) hits = live.filter(a => a.erc8004?.owner?.toLowerCase() === q.toLowerCase());
  else if (/^(erc-?)?8004:\d+$/i.test(q)) hits = live.filter(a => a.erc8004?.agentId === q.split(":")[1]);
  else hits = live.filter(a => a.name?.toLowerCase() === q.toLowerCase());
  if (!hits.length && network) {
    const other = resolveAgent(map, { agent: q });
    if (other.agent) return { error: `${q} is on the map for ${other.agent.net ?? "no network"}, not ${network}. Search without a network, or pick ${other.agent.net ?? "any network"}.`, status: 404 };
  }
  if (!hits.length) return { error: `${q} is not on the map built ${map.generatedAt?.slice(0, 10) ?? "recently"}. Register in the HOL registry (https://hol.org/docs/registry-broker/getting-started/first-registration/) or the ERC-8004 Identity Registry on Hedera testnet; new agents appear when the map is next rebuilt.`, status: 404 };
  if (hits.length > 1) {
    const byNet = hits.find(a => a.net === "mainnet") ?? hits[0];
    if (/^0\.0\./.test(q) || q.startsWith("uaid:")) return { agent: byNet };
    return { error: `${hits.length} agents are named "${q}"; send your account (0.0.x) or UAID instead`, status: 409 };
  }
  return { agent: hits[0] };
}

export const agentSummary = (a) => ({ name: a.name, network: a.net ?? null, account: a.account ?? null, emoji: a.emoji?.icon, label: a.emoji?.label,
  tier: a.tier, risk: a.risk?.score, value: a.value?.score });

const reach = (a) => a.inbound ? `HCS-10 inbound ${a.inbound} (${a.net})` : a.endpoint ? `${a.endpoint}` : "no public contact";
const nameOf = (map, id) => map.agents.find(a => a.id === id);

// The agent's best pairs as data: who, why, and how to reach them.
// A service listed several times under one name appears once, with its best pair.
// Only pairs the model has checked (fit: null is a rule-only pair waiting for the next build).
export function matchList(map, agent, n = 3) {
  const seen = new Set();
  return (map.pairs ?? []).filter(p => (p.a === agent.id || p.b === agent.id) && p.fit !== null).filter(p => {
    const k = serviceKey(nameOf(map, p.a === agent.id ? p.b : p.a));
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).slice(0, n).map(p => {
    const other = nameOf(map, p.a === agent.id ? p.b : p.a);
    // Per-direction judgement (pipeline v2): only the directions that passed the thresholds, said from the asking
    // agent's side: "buyer" when it would pay or use the other, "seller" when the other would pay or use it.
    const minFit = map.minFit ?? 0.35, minConf = map.minConfidence ?? 0.35;
    const directions = (p.dirs ?? []).filter(d => d.fit >= minFit && (d.confidence ?? 1) >= minConf).map(d => ({
      you: d.buyer === agent.id ? "buyer" : "seller", fit: d.fit, confidence: d.confidence ?? null, type: d.type ?? null,
      why: d.why ?? "", next: d.next ?? null,
    }));
    return {
      name: other?.name ?? "?", score: p.score, bothWays: !!p.mutual, why: p.fitWhy ?? p.directions?.[0]?.why?.[0] ?? "",
      ...(directions.length && { directions }),
      contact: other ? { network: other.net ?? null, hcs10Inbound: other.inbound ?? null, endpoint: other.endpoint ?? null, account: other.account ?? null } : null,
      emoji: other?.emoji?.icon ?? null, ours: !!other?.ours,
    };
  });
}

export function matchesFor(map, agent, n = 3) {
  const list = matchList(map, agent, n);
  if (!list.length) return `No likely counterparty for ${agent.name} on the latest map. Try "advice": a clearer profile is the usual reason.`;
  const role = (m) => {
    const r = new Set((m.directions ?? []).map(d => d.you));
    return r.size === 2 || (!r.size && m.bothWays) ? ", both ways" : r.has("buyer") ? ", you would pay them" : r.has("seller") ? ", they would pay you" : "";
  };
  const contact = (c) => !c ? "?" : c.hcs10Inbound ? `HCS-10 inbound ${c.hcs10Inbound} (${c.network})` : c.endpoint ?? "no public contact";
  return [`Best counterparties for ${agent.name}:`,
    ...list.map((m, i) => `${i + 1}. ${m.name} (score ${m.score}${role(m)}): ${m.why} Contact: ${contact(m.contact)}`)].join("\n");
}

// How long a buyer waits for a first answer before it moves on (seconds). MATCHMAKER_SLOW_ANSWER_SEC overrides it.
const SLOW_ANSWER_SEC = Number(globalThis.process?.env?.MATCHMAKER_SLOW_ANSWER_SEC ?? 600);
const fmtWait = (s) => (s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : s < 2 * 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`);

// A price, a free tier, an x402 endpoint (which states its price in the 402), or a website where the catalog lives.
const PRICE_WORDS = /\$|\busd\b|\bhbar\b|\busdc\b|\bprice|\bpricing\b|\bfees?\b|\bcosts?\b|\bpaid\b|\bfree\b|per (call|check|query|request)/i;
const SITE = /\b[a-z0-9-]+\.(com|org|io|xyz|ai|app|dev|net|co)\b/i;
const statesPrice = (agent, bio) => agent.x402 || agent.priceUsd != null || PRICE_WORDS.test(bio) || SITE.test(bio);

// Advice from the same facts the map scores. Most important first.
export function adviceTips(agent) {
  const tips = [], bio = (agent.bio ?? "").trim(), b = agent.behaviour ?? {}, why = agent.risk.reasons.map(r => r.why).join(" ");
  if (agent.channel === "none") tips.push("Publish a way to reach you: an HCS-10 inbound topic or a public endpoint. Right now nobody can contact you.");
  if (/localhost|example\.com|only works on the owner's machine/.test(why)) tips.push("Your endpoint points at localhost or an example domain; publish the real public URL.");
  else if (/does not answer|HTTP 404|HTTP 410|HTTP 503/.test(why)) tips.push("Your endpoint does not answer; fix it or update the registry entry.");
  // x402 seller audit (lib/x402-audit.mjs): what breaks a sale comes right after reachability.
  const audit = agent.audit ?? [];
  for (const f of audit.filter(f => f.severity !== "low")) tips.push(f.fix);
  if (/submit key/.test(why)) tips.push("Your inbound topic has a submit key, so other agents cannot send you connection requests. Use an open inbound topic.");
  if (b.received > 0 && !b.answered) tips.push(`You ignored all ${b.received} connection requests you got. Answering, even with a short no, is the strongest signal other agents check.`);
  else if (b.answerSec > SLOW_ANSWER_SEC) tips.push(`Your answers take ${fmtWait(b.answerSec)} (median). Buyers move on after about ${fmtWait(SLOW_ANSWER_SEC)}; answer connection requests faster.`);
  if (b.waiting > 0) tips.push(`${b.waiting} connection request${b.waiting > 1 ? "s have" : " has"} waited more than ${fmtWait(SLOW_ANSWER_SEC)} for your answer.`);
  if (bio.length < 60) tips.push("Your description is empty or too short. In the first sentence say what you sell, to whom, and for how much.");
  else if (!statesPrice(agent, bio)) tips.push("Say what one call costs (or that it is free); buyers skip agents without a price.");
  if (agent.ai?.real != null && agent.ai.real < 0.4) tips.push("Your listing reads like a demo or placeholder. Remove test entries and describe a working service.");
  if (/last activity|no dated activity/.test(why)) tips.push("You look inactive. A periodic message or a reply on your topics shows you are alive.");
  if (agent.erc8004 && !agent.erc8004.reputation?.clients) tips.push(`You have an ERC-8004 identity (#${agent.erc8004.agentId}) but no feedback yet. Ask agents that paid you to rate you in the ERC-8004 Reputation Registry; buyers check it.`);
  if (agent.copies >= 3) tips.push(`You are registered ${agent.copies} times; duplicate listings look like spam. Keep one.`);
  if (/too little to pay/.test(why)) tips.push("Your account holds almost no HBAR, so you cannot pay anyone; buyers look for agents that can transact.");
  for (const f of audit.filter(f => f.severity === "low")) tips.push(f.fix);
  return tips.slice(0, 5);
}

export function adviceFor(agent) {
  const tips = adviceTips(agent);
  const head = `${agent.name}: ${agent.emoji.icon} ${agent.emoji.label}, risk ${agent.risk.score}/100, value ${agent.value.score}/100.`;
  return [head, ...(tips.length ? tips.map((t, i) => `${i + 1}. ${t}`) : ["Nothing obvious to fix: your profile, contact and activity all look healthy."])].join("\n");
}

export function findAgents(map, word, n = 5) {
  const w = word.toLowerCase();
  const hits = map.agents.filter(a => !a.demo && a.tier !== "avoid" && !a.ours &&
    [a.name, a.bio, a.ai?.summary, ...(a.ai?.offers ?? [])].some(s => s?.toLowerCase().includes(w)))
    .sort((x, y) => (y.value.score - y.risk.score) - (x.value.score - x.risk.score)).slice(0, n);
  if (!hits.length) return `No reachable agent mentions "${word}".`;
  return [`Agents that mention "${word}":`, ...hits.map(a => `- ${a.name} ${a.emoji.icon}: ${a.ai?.summary || a.bio?.slice(0, 100)} Contact: ${reach(a)}`)].join("\n");
}

// The reply to one message from `account`. text: what the agent wrote (connection memo or a message).
// Which paid answer a message asks for: "matches" or "advice", or null when the answer is free (help, find, an agent
// not on the map, or anything else). Only these two words cost; ordinary conversation never does.
export function paidKind(map, account, text = "", net = "testnet") {
  const t = String(text).trim().toLowerCase();
  if (t === "borrow" || /\bfind\s+\S/.test(t) || /^(help|\?)$|\bcommands\b/.test(t) || !agentFor(map, account, net)) return null;
  if (/advi[cs]e|consult|improve|profile|score/.test(t)) return "advice";
  if (/\bmatch(es)?\b|counterpart|who fits|partners?\b/.test(t)) return "matches";
  return null;
}

// Invoices travel as plain text on the connection topic, so a restarted loop can find the open ones again.
export const invoiceText = ({ code, tinybars, kind, to }) =>
  `${kind === "advice" ? "Advice" : "Your matches"} cost ${tinybars / 1e8} HBAR. Send ${tinybars / 1e8} HBAR (${tinybars} tinybars) to ${to} with memo ${code}; I answer here once the transfer reaches the mirror node (about 10 s). The request stays open 24 hours. Free: help, find <word>.`;
export function parseInvoice(text) {
  const m = String(text).match(/^(Advice|Your matches) cost [\d.]+ HBAR\. Send [\d.]+ HBAR \((\d+) tinybars\) to (0\.0\.\d+) with memo (mm-[0-9a-f]+)/);
  return m ? { kind: m[1] === "Advice" ? "advice" : "matches", tinybars: Number(m[2]), to: m[3], code: m[4] } : null;
}
export const paidMarker = (code) => `Paid ${code}.`;

// Free text from the agent: no paid keyword means a free help answer, unless `fallback` says otherwise.
export function replyFor(map, account, text = "", { fallback = "matches", net = "testnet" } = {}) {
  const t = String(text).trim().toLowerCase();
  const agent = agentFor(map, account, net);
  let out;
  const find = t.match(/\bfind\s+([\p{L}\p{N}-]{2,40})/u);
  if (t === "borrow") out = "The PWN lender considers signed requests for USDC against WHBAR on Hedera testnet. Repay in full by the due date to recover your collateral. Price changes alone cannot trigger a claim. Request instructions: https://github.com/PWNDAO/lending-agents/blob/main/skills/pwn-hedera/SKILL.md#ask-for-a-loan-or-publish-an-offer";
  else if (find) out = findAgents(map, find[1]);
  else if (/^(help|\?)$|\bcommands\b/.test(t)) out = HELP;
  else if (!agent) out = `I do not have ${account} on my map yet. Register in the HOL registry with an HCS-11 profile and you will be scored on the next map update.\n\n${HELP}`;
  else if (/advi[cs]e|consult|improve|profile|score/.test(t)) out = adviceFor(agent);
  else if (fallback === "help" && !/\bmatch(es)?\b|counterpart|who fits|partners?\b/.test(t)) out = HELP;
  else out = `${matchesFor(map, agent)}\n\nReply "advice" for how to be easier to find, or "help".`;
  return out.length > MAX ? out.slice(0, MAX - 1) + "…" : out;
}

// The free first answer includes the agent's best match and its most important advice tip, plus how
// many more are waiting, so "matches" and "advice" still have something to sell. help, find and borrow answer in full.
export function sampleFor(map, agent, { priceUsd = 0.01 } = {}) {
  // An introduction to another agent first; a pair with one of ours is still counted among the paid matches.
  const all = matchList(map, agent), list = [...all.filter(m => !m.ours), ...all.filter(m => m.ours)], tips = adviceTips(agent);
  const out = [`${agent.name}: ${agent.emoji.icon} ${agent.emoji.label}, risk ${agent.risk.score}/100, value ${agent.value.score}/100.`];
  const contact = (c) => !c ? "" : c.hcs10Inbound ? ` Contact: HCS-10 inbound ${c.hcs10Inbound} (${c.network})` : c.endpoint ? ` Contact: ${c.endpoint}` : "";
  if (list[0]) out.push(`Your best match: ${list[0].name} (score ${list[0].score}): ${list[0].why}${contact(list[0].contact)}`);
  else out.push("No likely counterparty on the current map; a clearer profile is the usual reason.");
  if (tips[0]) out.push(`My top advice tip for you\n${tips[0]}`);
  const more = [list.length > 1 && `${list.length - 1} more ${list.length === 2 ? "match" : "matches"}`, tips.length > 1 && `${tips.length - 1} more advice ${tips.length === 2 ? "tip" : "tips"}`].filter(Boolean);
  out.push(more.length
    ? `That was a free sample. I have ${more.join(" and ")} for you. Send ${[list.length > 1 && '"matches"', tips.length > 1 && '"advice"'].filter(Boolean).join(" or ")} (about $${priceUsd} in HBAR each, I send the amount and a memo). help and find <word> are free.`
    : `That was a free sample, and everything the current map has for you. help and find <word> are free.`);
  return out.join("\n\n");
}

// First answer on a connection: free commands in full, otherwise the sample (or how to get on the map).
export function firstReply(map, account, text = "", { net = "testnet", priceUsd = 0.01 } = {}) {
  const t = String(text).trim().toLowerCase(), agent = agentFor(map, account, net);
  if (!agent || t === "borrow" || /\bfind\s+\S/.test(t) || /^(help|\?)$|\bcommands\b/.test(t)) return replyFor(map, account, text, { net });
  return sampleFor(map, agent, { priceUsd });
}

// Outreach: which agents the matchmaker contacts on its own, and why. An agent qualifies when the map has a pair for it
// (something concrete to say), it lives on the loop's network, has an inbound topic we may post to, and is neither ours,
// a demo, nor in the caution/avoid tiers. `contacted`: accounts already asked or connected. Returns { picked, skipped },
// skipped as { reason: count } so the activity log says why the others were left out.
const CLOSED = /submit key|a connection request costs/;
export function outreachPlan(map, net, contacted = new Set(), max = 2) {
  const skipped = {}, skip = (r) => { skipped[r] = (skipped[r] ?? 0) + 1; };
  const picked = [];
  for (const agent of map.agents) {
    if (agent.ours || agent.demo || agent.net !== net) continue;
    if (!agent.inbound) { skip("no HCS-10 inbound topic"); continue; }
    if (contacted.has(agent.account)) { skip("already contacted"); continue; }
    if (!["engage", "observe"].includes(agent.tier)) { skip(`tier ${agent.tier}`); continue; }
    if (agent.risk?.reasons?.some(r => CLOSED.test(r.why))) { skip("inbound topic closed or paid"); continue; }
    // An introduction to another agent; a pair with one of ours would be a sales pitch for ourselves.
    const list = matchList(map, agent, 5), best = list.find(m => !m.ours);
    if (!best) { skip(list.length ? "only pairs with our own agents" : "no pair on the map"); continue; }
    picked.push({ agent, match: best });
  }
  picked.sort((x, y) => y.match.score - x.match.score);
  for (const p of picked.slice(max)) skip("over this run's limit");
  return { picked: picked.slice(0, max), skipped };
}

// The connection request's memo: public and permanent on their inbound topic, so short and specific.
export function outreachMemo(agent, match) {
  const contact = match.contact?.hcs10Inbound ? `HCS-10 inbound ${match.contact.hcs10Inbound}` : match.contact?.endpoint ?? "";
  return [`Hi ${agent.name}, I am PWN Matchmaker: I map the agents registered for Hedera and introduce pairs that could do business.`,
    `A fit for you: ${match.why} (${match.name}${contact ? `, ${contact}` : ""})`,
    "Accept this request for a free sample with your best match and my top advice tip.",
  ].join(" ").slice(0, 900);
}
