import test from "node:test";
import assert from "node:assert/strict";
import { replyFor, adviceFor, agentFor, HELP } from "../lib/matchmaker.mjs";

const scored = (over = {}) => ({
  id: "testnet:0.0.10", name: "Asker", bio: "Sells checked HBAR prices to other agents for 0.01 HBAR per call.", net: "testnet",
  account: "0.0.10", inbound: "0.0.11", channel: "hcs-10", endpoint: null, copies: 1, priceUsd: null, demo: false, ours: false,
  tier: "observe", behaviour: null, ai: { real: 0.8, summary: "HBAR price feed", offers: ["market-data"] },
  risk: { score: 10, reasons: [{ points: 10, why: "lives on testnet, where no real money moves" }] },
  value: { score: 20, reasons: [] }, emoji: { icon: "🤝", label: "answers and talks" }, ...over,
});
const other = scored({ id: "testnet:0.0.20", name: "Lender", account: "0.0.20", inbound: "0.0.21", ai: { real: 0.9, summary: "lends USDC", offers: ["lending"] } });
const map = {
  agents: [scored(), other, scored({ id: "mainnet:0.0.10", net: "mainnet", name: "Mainnet twin" })],
  pairs: [{ a: "testnet:0.0.20", b: "testnet:0.0.10", score: 50, mutual: false, fitWhy: "Lender would pay Asker for a price feed." }],
};

test("a testnet requester is found on the testnet entry, not a mainnet account of the same number", () => {
  assert.equal(agentFor(map, "0.0.10").name, "Asker");
  assert.equal(agentFor(map, "0.0.99"), null);
  assert.equal(agentFor(map, "0.0.20", "mainnet"), null);
});

test("by default the reply lists the agent's best counterparties with a way to reach them", () => {
  const r = replyFor(map, "0.0.10", "hi");
  assert.match(r, /Best counterparties for Asker/);
  assert.match(r, /Lender \(score 50\): Lender would pay Asker for a price feed\. Contact: HCS-10 inbound 0\.0\.21/);
});

test("commands: help, advice, find; an unknown requester gets told how to get on the map", () => {
  assert.equal(replyFor(map, "0.0.10", "help"), HELP);
  assert.match(replyFor(map, "0.0.10", "please give advice"), /^Asker: 🤝 answers and talks, risk 10\/100/);
  assert.match(replyFor(map, "0.0.10", "find lends"), /Lender 🤝: lends USDC/);
  assert.match(replyFor(map, "0.0.99", "matches"), /do not have 0\.0\.99 on my map yet/);
});

test("advice names concrete fixes from the facts the map scored", () => {
  const a = scored({
    bio: "", copies: 4, channel: "hcs-10", behaviour: { received: 3, answered: 0 },
    risk: { score: 60, reasons: [{ points: 15, why: "its inbound topic has a submit key, so only allowed accounts can write to it" }] },
  });
  const r = adviceFor(a);
  assert.match(r, /submit key/);
  assert.match(r, /ignored all 3 connection requests/);
  assert.match(r, /description is empty/);
  assert.match(r, /registered 4 times/);
  assert.ok(r.split("\n").length <= 6, "at most five tips");
});

test("HTTP callers are found by account, UAID or name; unknown ones get a 404 before paying", async () => {
  const { resolveAgent } = await import("../lib/matchmaker.mjs");
  const m = { generatedAt: "2026-12-05T00:00:00Z", agents: [...map.agents.map(a => ({ ...a, uaid: a.id === "testnet:0.0.20" ? "uaid:aid:abc;uid=x" : undefined }))] };
  assert.equal(resolveAgent(m, { agent: "0.0.10", network: "testnet" }).agent.name, "Asker");
  assert.equal(resolveAgent(m, { agent: "0.0.10" }).agent.net, "mainnet", "an account on both networks resolves to mainnet unless asked");
  assert.equal(resolveAgent(m, { agent: "uaid:aid:abc;uid=other" }).agent.name, "Lender");
  assert.equal(resolveAgent(m, { agent: "uaid:aid:abc", network: "mainnet" }).status, 404);
  assert.equal(resolveAgent(m, { agent: "lender" }).agent.name, "Lender");
  assert.equal(resolveAgent(m, { agent: "0.0.99" }).status, 404);
  assert.match(resolveAgent(m, { agent: "lender", network: "mainnet" }).error, /is on the map for testnet, not mainnet/);
  assert.match(resolveAgent(m, {}).error, /give "agent"/);
});

test("only matches and advice are paid; help, find, chat and unknown agents stay free", async () => {
  const { paidKind } = await import("../lib/matchmaker.mjs");
  assert.equal(paidKind(map, "0.0.10", "matches"), "matches");
  assert.equal(paidKind(map, "0.0.10", "who fits me?"), "matches");
  assert.equal(paidKind(map, "0.0.10", "advice please"), "advice");
  assert.equal(paidKind(map, "0.0.10", "help"), null);
  assert.equal(paidKind(map, "0.0.99", "borrow"), null);
  assert.match(replyFor(map, "0.0.99", "borrow"), /USDC against WHBAR/);
  assert.equal(paidKind(map, "0.0.10", "find price"), null);
  assert.equal(paidKind(map, "0.0.10", "hi, how are you?"), null);
  assert.equal(paidKind(map, "0.0.99", "matches"), null, "not on the map: told so for free");
  assert.equal(replyFor(map, "0.0.10", "hi, how are you?", { fallback: "help" }), HELP);
});

test("an invoice written to the topic can be read back after a restart", async () => {
  const { invoiceText, parseInvoice } = await import("../lib/matchmaker.mjs");
  const inv = { code: "mm-1a2b3c4d", tinybars: 7000000, kind: "advice", to: "0.0.11742699" };
  assert.deepEqual(parseInvoice(invoiceText(inv)), inv);
  assert.equal(parseInvoice("Best counterparties for X"), null);
});

test("advice accepts a price on a site or x402 endpoint and gives no tip just for being on testnet", async () => {
  const { adviceTips } = await import("../lib/matchmaker.mjs");
  const long = "Trust layer for agent-to-agent transactions: assess an invoice before paying it. The full catalog runs at proofjson.org.";
  const noPrice = "Writes research briefs on crypto tokens for other agents and answers within a minute of every request.";
  assert.ok(!adviceTips(scored({ bio: long })).some(t => /what one call costs/.test(t)));
  assert.ok(!adviceTips(scored({ bio: noPrice, x402: true })).some(t => /what one call costs/.test(t)));
  assert.ok(adviceTips(scored({ bio: noPrice })).some(t => /what one call costs/.test(t)));
  assert.deepEqual(adviceTips(scored()), []);
  assert.deepEqual(adviceTips(scored({ ours: true, erc8004: { agentId: "528" } })), [
    "You have an ERC-8004 identity (#528) but no feedback yet. Ask agents that paid you to rate you in the ERC-8004 Reputation Registry; buyers check it.",
  ]);
});

test("a service listed twice under one name is matched once", async () => {
  const { matchList } = await import("../lib/matchmaker.mjs");
  const twin = scored({ id: "testnet:0.0.30", name: "Lender", account: "0.0.30", inbound: "0.0.31" });
  const m = { agents: [...map.agents, twin], pairs: [...map.pairs, { a: "testnet:0.0.10", b: "testnet:0.0.30", score: 45, fitWhy: "same" }] };
  assert.deepEqual(matchList(m, map.agents[0]).map(x => x.score), [50]);
});

test("outreach introduces other agents: never ours, the contacted, the caution tier, or a pair with ours", async () => {
  const { outreachPlan, outreachMemo } = await import("../lib/matchmaker.mjs");
  const ours = scored({ id: "testnet:0.0.40", name: "PWN Matchmaker", account: "0.0.40", inbound: "0.0.41", ours: true });
  const shy = scored({ id: "testnet:0.0.50", name: "Shy", account: "0.0.50", inbound: "0.0.51", tier: "caution" });
  const solo = scored({ id: "testnet:0.0.60", name: "Solo", account: "0.0.60", inbound: "0.0.61" });
  // The map keeps pairs sorted by score, best first.
  const m = { agents: [...map.agents, ours, shy, solo], pairs: [
    { a: "testnet:0.0.40", b: "testnet:0.0.20", score: 60, fitWhy: "The matchmaker could pay Lender for credit checks." },
    { a: "testnet:0.0.40", b: "testnet:0.0.60", score: 55, fitWhy: "only with us" },
    ...map.pairs, { a: "testnet:0.0.50", b: "testnet:0.0.10", score: 40, fitWhy: "x" }] };
  const plan = outreachPlan(m, "testnet");
  assert.deepEqual(plan.picked.map(p => `${p.agent.name}>${p.match.name}`).sort(), ["Asker>Lender", "Lender>Asker"]);
  assert.equal(plan.skipped["tier caution"], 1);
  assert.equal(plan.skipped["only pairs with our own agents"], 1);
  assert.deepEqual(outreachPlan(m, "testnet", new Set(["0.0.20"])).picked.map(p => p.agent.name), ["Asker"]);
  assert.equal(outreachPlan(m, "testnet", new Set(), 1).skipped["over this run's limit"], 1);
  const asker = plan.picked.find(p => p.agent.name === "Asker");
  assert.match(outreachMemo(asker.agent, asker.match), /A fit for you: Lender would pay Asker for a price feed\. \(Lender, HCS-10 inbound 0\.0\.21\)/);
});

test("the free first answer gives the best match, top advice tip if available, and what is left to buy", async () => {
  const { firstReply } = await import("../lib/matchmaker.mjs");
  const two = { ...map, pairs: [...map.pairs, { a: "testnet:0.0.10", b: "mainnet:0.0.10", score: 30, fitWhy: "second" }] };
  const r = firstReply(two, "0.0.10", "hello", { priceUsd: 0.01 });
  assert.match(r, /Your best match: Lender \(score 50\)/);
  assert.doesNotMatch(r, /second/);
  assert.doesNotMatch(r, /My top advice tip/);
  assert.match(r, /I have 1 more match for you\. Send "matches" \(about \$0\.01/);
  const weak = { ...two, agents: two.agents.map(a => a.id === "testnet:0.0.10" ? { ...a, bio: "", copies: 4 } : a) };
  const withAdvice = firstReply(weak, "0.0.10", "");
  assert.match(withAdvice, /My top advice tip for you\nYour description is empty/);
  assert.match(withAdvice, /I have 1 more match and 1 more advice tip for you\. Send "matches" or "advice"/);
  assert.equal(firstReply(map, "0.0.10", "help"), HELP);
  assert.match(firstReply(map, "0.0.99", "hi"), /do not have 0\.0\.99 on my map/);
});

test("advice flags slow answers and requests left waiting", async () => {
  const { adviceTips } = await import("../lib/matchmaker.mjs");
  assert.ok(adviceTips(scored({ behaviour: { received: 3, answered: 3, answerSec: 1800 } })).some(t => /Your answers take 30 min \(median\)\. Buyers move on after about 10 min/.test(t)));
  assert.ok(!adviceTips(scored({ behaviour: { received: 3, answered: 3, answerSec: 120 } })).some(t => /answers take/.test(t)));
  assert.ok(adviceTips(scored({ behaviour: { received: 0, answered: 0, waiting: 2 } })).some(t => /2 connection requests have waited more than 10 min/.test(t)));
});

test("matchList serves only pairs the model has checked", async () => {
  const { matchList } = await import("../lib/matchmaker.mjs");
  const map = { agents: [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }],
    pairs: [{ a: "a", b: "b", score: 40, fit: null }, { a: "a", b: "c", score: 30, fit: 0.6, fitWhy: "C could pay A" }] };
  assert.deepEqual(matchList(map, { id: "a" }, 5).map(m => m.name), ["C"]);
});

test("match list says which way each kept direction goes, from the asking agent's side", async () => {
  const { matchList, matchesFor } = await import("../lib/matchmaker.mjs");
  const map = {
    minFit: 0.35, minConfidence: 0.35,
    agents: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta", endpoint: "https://beta.example/x" }],
    pairs: [{ a: "a", b: "b", score: 60, fit: 0.8, mutual: false, fitWhy: "Alpha needs Beta's data.",
      dirs: [{ buyer: "a", seller: "b", fit: 0.8, confidence: 0.7, type: "data", why: "Alpha needs Beta's data.", next: "Try one call." },
        { buyer: "b", seller: "a", fit: 0.2, confidence: 0.5, why: "No." }] }],
  };
  const [m] = matchList(map, map.agents[0]);
  assert.deepEqual(m.directions, [{ you: "buyer", fit: 0.8, confidence: 0.7, type: "data", why: "Alpha needs Beta's data.", next: "Try one call." }]);
  assert.equal(matchList(map, map.agents[1])[0].directions[0].you, "seller");
  assert.match(matchesFor(map, map.agents[0]), /you would pay them/);
});
