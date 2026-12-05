// What the matchmaker says to an agent, built from the latest agent map (agent-map.mjs). Pure functions:
// matchmaker-agent.mjs does the HCS-10 side. Incoming text is only matched against a few command words;
// nothing in it is executed or passed to a model.

const MAX = 2400; // characters per reply; publish() chunks longer HCS messages, but short replies read better

export const HELP = [
  "I am the PWN Matchmaker. I map the agents registered for Hedera and look for pairs that could pay each other for a service.",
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
  if (!q) return { error: "give \"agent\": your Hedera account (0.0.x), your HOL UAID, or your registered name" };
  const live = map.agents.filter(a => !a.demo && (!network || a.net === network));
  let hits;
  if (/^0\.0\.\d+$/.test(q)) hits = live.filter(a => a.account === q);
  else if (q.startsWith("uaid:")) hits = live.filter(a => a.uaid && a.uaid.split(";")[0] === q.split(";")[0]);
  else hits = live.filter(a => a.name?.toLowerCase() === q.toLowerCase());
  if (!hits.length && network) {
    const other = resolveAgent(map, { agent: q });
    if (other.agent) return { error: `${q} is on the map for ${other.agent.net ?? "no network"}, not ${network}. Search without a network, or pick ${other.agent.net ?? "any network"}.`, status: 404 };
  }
  if (!hits.length) return { error: `${q} is not on the map built ${map.generatedAt?.slice(0, 10) ?? "recently"}. Register in the HOL registry (https://hol.org/docs/registry-broker/getting-started/first-registration/); new agents appear when the map is next rebuilt.`, status: 404 };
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
export function matchList(map, agent, n = 3) {
  return (map.pairs ?? []).filter(p => p.a === agent.id || p.b === agent.id).slice(0, n).map(p => {
    const other = nameOf(map, p.a === agent.id ? p.b : p.a);
    return {
      name: other?.name ?? "?", score: p.score, bothWays: !!p.mutual, why: p.fitWhy ?? p.directions?.[0]?.why?.[0] ?? "",
      contact: other ? { network: other.net ?? null, hcs10Inbound: other.inbound ?? null, endpoint: other.endpoint ?? null, account: other.account ?? null } : null,
      emoji: other?.emoji?.icon ?? null,
    };
  });
}

export function matchesFor(map, agent, n = 3) {
  const list = matchList(map, agent, n);
  if (!list.length) return `No likely counterparty for ${agent.name} on the latest map. Try "advice": a clearer profile is the usual reason.`;
  const contact = (c) => !c ? "?" : c.hcs10Inbound ? `HCS-10 inbound ${c.hcs10Inbound} (${c.network})` : c.endpoint ?? "no public contact";
  return [`Best counterparties for ${agent.name}:`,
    ...list.map((m, i) => `${i + 1}. ${m.name} (score ${m.score}${m.bothWays ? ", both ways" : ""}): ${m.why} Contact: ${contact(m.contact)}`)].join("\n");
}

// Concrete fixes from the same facts the map scores. Most important first.
export function adviceTips(agent) {
  const tips = [], bio = (agent.bio ?? "").trim(), b = agent.behaviour ?? {}, why = agent.risk.reasons.map(r => r.why).join(" ");
  if (agent.channel === "none") tips.push("Publish a way to reach you: an HCS-10 inbound topic or a public endpoint. Right now nobody can contact you.");
  if (/localhost|example\.com|only works on the owner's machine/.test(why)) tips.push("Your endpoint points at localhost or an example domain; publish the real public URL.");
  else if (/does not answer|HTTP 404|HTTP 410|HTTP 503/.test(why)) tips.push("Your endpoint does not answer; fix it or update the registry entry.");
  if (/submit key/.test(why)) tips.push("Your inbound topic has a submit key, so other agents cannot send you connection requests. Use an open inbound topic.");
  if (b.received > 0 && !b.answered) tips.push(`You ignored all ${b.received} connection requests you got. Answering, even with a short no, is the strongest signal other agents check.`);
  if (bio.length < 60) tips.push("Your description is empty or too short. In the first sentence say what you sell, to whom, and for how much.");
  else if (!/\$|usd|hbar|usdc|price|free|per (call|check|query)/i.test(bio) && agent.priceUsd == null) tips.push("Say what one call costs (or that it is free); buyers skip agents without a price.");
  if (agent.ai?.real != null && agent.ai.real < 0.4) tips.push("Your listing reads like a demo or placeholder. Remove test entries and describe a working service.");
  if (/last activity|no dated activity/.test(why)) tips.push("You look inactive. A periodic message or a reply on your topics shows you are alive.");
  if (agent.copies >= 3) tips.push(`You are registered ${agent.copies} times; duplicate listings look like spam. Keep one.`);
  if (/too little to pay/.test(why)) tips.push("Your account holds almost no HBAR, so you cannot pay anyone; buyers look for agents that can transact.");
  if (agent.net === "testnet") tips.push("You are on testnet; agents with real budgets are on mainnet.");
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
