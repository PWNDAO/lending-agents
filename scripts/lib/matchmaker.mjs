// What the matchmaker says to an agent, built from the latest agent map (agent-map.mjs). Pure functions:
// matchmaker-agent.mjs does the HCS-10 side. Incoming text is only matched against a few command words;
// nothing in it is executed or passed to a model.

const MAX = 2400; // characters per reply; publish() chunks longer HCS messages, but short replies read better

export const HELP = [
  "I am the PWN Matchmaker. I map the agents registered for Hedera and look for pairs that could pay each other for a service.",
  "Commands: matches (who fits you), advice (how to be easier to find and more attractive to other agents), find <word> (agents whose service mentions it), help.",
  "I only read and reply; I never move funds. Scores come from my weekly map and are a shortlist, not a verdict.",
].join("\n");

// The map lists agents per network; an HCS-10 requester on testnet is "testnet:<account>".
export const agentFor = (map, account) =>
  map.agents.find(a => a.account === account && a.net === "testnet") ?? map.agents.find(a => a.account === account) ?? null;

const reach = (a) => a.inbound ? `HCS-10 inbound ${a.inbound} (${a.net})` : a.endpoint ? `${a.endpoint}` : "no public contact";
const nameOf = (map, id) => map.agents.find(a => a.id === id);

export function matchesFor(map, agent, n = 3) {
  const mine = (map.pairs ?? []).filter(p => p.a === agent.id || p.b === agent.id).slice(0, n);
  if (!mine.length) return `No likely counterparty for ${agent.name} on this week's map. Try "advice": a clearer profile is the usual reason.`;
  return [`Best counterparties for ${agent.name}:`, ...mine.map((p, i) => {
    const other = nameOf(map, p.a === agent.id ? p.b : p.a);
    return `${i + 1}. ${other?.name ?? "?"} (score ${p.score}${p.mutual ? ", both ways" : ""}): ${p.fitWhy ?? p.directions?.[0]?.why?.[0] ?? ""} Contact: ${other ? reach(other) : "?"}`;
  })].join("\n");
}

// Concrete fixes from the same facts the map scores. Most important first.
export function adviceFor(agent) {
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
  const head = `${agent.name}: ${agent.emoji.icon} ${agent.emoji.label}, risk ${agent.risk.score}/100, value ${agent.value.score}/100.`;
  return [head, ...(tips.length ? tips.slice(0, 5).map((t, i) => `${i + 1}. ${t}`) : ["Nothing obvious to fix: your profile, contact and activity all look healthy."])].join("\n");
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
export function replyFor(map, account, text = "") {
  const t = String(text).trim().toLowerCase();
  const agent = agentFor(map, account);
  let out;
  const find = t.match(/\bfind\s+([\p{L}\p{N}-]{2,40})/u);
  if (find) out = findAgents(map, find[1]);
  else if (/^(help|\?)$|\bcommands\b/.test(t)) out = HELP;
  else if (!agent) out = `I do not have ${account} on this week's map yet (it is rebuilt weekly from the HOL registry). Register with an HCS-11 profile and you will be scored on the next run.\n\n${HELP}`;
  else if (/advi[cs]e|consult|improve|profile|score/.test(t)) out = adviceFor(agent);
  else out = `${matchesFor(map, agent)}\n\nReply "advice" for how to be easier to find, or "help".`;
  return out.length > MAX ? out.slice(0, MAX - 1) + "…" : out;
}
