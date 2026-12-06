import test from "node:test";
import assert from "node:assert/strict";
import { endpointKind, hederaIdOf, topicFees } from "../lib/agent-index.mjs";
import { assess, findMatches, demandFor, unreachable, candidates, pairTable, applyJudgement } from "../lib/agent-score.mjs";
import { inputOf } from "../lib/agent-classify.mjs";

const NOW = Date.parse("2026-12-05T00:00:00Z");
const daysAgo = (d) => new Date(NOW - d * 86400e3).toISOString();
const agent = (over = {}) => ({
  id: over.id ?? "mainnet:0.0.1", name: "A", bio: "", net: "mainnet", account: "0.0.1", inbound: "0.0.2",
  channel: "hcs-10", endpoint: null, endpointKind: "none", copies: 1, priceUsd: null, offers: [], wants: [],
  prospect: null, ours: false, demo: false, probe: null, behaviour: null,
  facts: { balanceHbar: 50, created: daysAgo(400), lastTx: daysAgo(2), inboundFeeHbar: 0, inboundFeeTokens: [], inboundSubmitKey: false, inboundDeleted: false },
  ...over,
});
const reasons = (r) => r.reasons.map(x => x.why).join(" | ");

test("endpoint kinds separate unreachable, temporary and public URLs", () => {
  assert.equal(endpointKind(null), "none");
  assert.equal(endpointKind("http://localhost:3000/api"), "local");
  assert.equal(endpointKind("https://example.com/a2a"), "local");
  assert.equal(endpointKind("localhost"), "local");
  assert.equal(endpointKind("https://eager-cities-fold.loca.lt/"), "tunnel");
  assert.equal(endpointKind("https://402registry.com/mcp"), "public");
  assert.equal(endpointKind("https://notexample.com/"), "public");
  assert.equal(endpointKind("not a url"), "invalid");
});

test("broker uaids give the Hedera account, inbound topic and network", () => {
  const b = { uaid: "uaid:did:x_0.0.7124411;uid=0.0.7124410@0.0.7124407;registry=hol;proto=hcs-10;nativeId=hedera:testnet:0.0.7124407" };
  assert.deepEqual(hederaIdOf(b), { account: "0.0.7124407", inbound: "0.0.7124410", net: "testnet" });
  assert.deepEqual(hederaIdOf({ uaid: "uaid:aid:abc", inbound: "0.0.9" }), { account: null, inbound: "0.0.9", net: null });
});

test("topic fees split HBAR from tokens", () => {
  const f = topicFees({ custom_fees: { fixed_fees: [
    { amount: 50_000_000, collector_account_id: "0.0.5", denominating_token_id: null },
    { amount: 3, collector_account_id: "0.0.5", denominating_token_id: "0.0.456858" },
  ] } });
  assert.equal(f.hbar, 0.5);
  assert.deepEqual(f.tokens, [{ token: "0.0.456858", amount: 3 }]);
  assert.deepEqual(topicFees({}), { hbar: 0, tokens: [] });
});

test("a live, answering, paying agent is low risk and worth engaging", () => {
  const a = assess(agent({ behaviour: { sent: 2, received: 4, answered: 4, answerSec: 30, messagesSent: 10, paidAgents: 3, paidAgentsHbar: 12, payeeAgents: 2, paidByAgents: 0, paidOthers: 3, payees: 2, lastSeen: daysAgo(1) } }), NOW);
  assert.equal(a.risk.level, "low");
  assert.equal(a.tier, "engage");
  assert.equal(a.emoji.icon, "🛒");
  assert.ok(a.value.reasons.some(r => r.points === 10 && /paid 2 other agents \(3 payments, 12 HBAR\)/.test(r.why)));
});

test("payments between agents count per counterparty and stay small; value has no ceiling", () => {
  const one = assess(agent({ behaviour: { paidAgents: 1, paidAgentsHbar: 0.2, payeeAgents: 1, paidByAgents: 9, payerAgents: 1 } }), NOW);
  assert.deepEqual(one.value.reasons.filter(r => /paid/.test(r.why)).map(r => r.points), [5, 5]);
  const many = assess(agent({ behaviour: { paidAgents: 40, paidAgentsHbar: 100, payeeAgents: 12, paidByAgents: 0 } }), NOW);
  assert.equal(many.value.reasons.find(r => /paid 12 other agents/.test(r.why)).points, 15);
  const old = assess(agent({ behaviour: { paidAgents: 2, paidAgentsHbar: 1, paidByAgents: 0 } }), NOW); // a map from before payeeAgents
  assert.equal(old.value.reasons.find(r => /paid 1 other agent /.test(r.why)).points, 5);
  const rich = assess(agent({ channel: "http", endpoint: "https://x.app", endpointKind: "public", probe: { ok: true, status: 402 }, priceUsd: 0.01,
    behaviour: { sent: 3, received: 5, answered: 5, messagesSent: 9, paidAgents: 9, paidAgentsHbar: 5, payeeAgents: 3, paidByAgents: 9, payerAgents: 3 },
    erc8004: { agentId: "1", reputation: { clients: 5, knownClients: 3, tags: [] }, validation: { passedBy: 2, tags: [] } } }), NOW);
  assert.ok(rich.value.score > 100, `value ${rich.value.score}`);
  assert.ok(rich.risk.score <= 100);
});

test("a costly, silent agent is separated from the rest", () => {
  const a = assess(agent({ facts: { ...agent().facts, inboundFeeHbar: 2, lastTx: daysAgo(200) }, behaviour: { sent: 0, received: 3, answered: 0, paidAgents: 0, paidByAgents: 0, paidOthers: 0, lastSeen: daysAgo(200) } }), NOW);
  assert.equal(a.tier, "avoid");
  assert.equal(a.emoji.icon, "💸");
  const why = reasons(a.risk);
  assert.match(why, /costs 2 HBAR/);
  assert.match(why, /ignored all 3 connection requests/);
  assert.match(why, /200 days ago/);
});

test("unreachable agents are named with the reason", () => {
  assert.match(unreachable(agent({ facts: { ...agent().facts, inboundSubmitKey: true } })), /submit key/);
  assert.match(unreachable(agent({ channel: "http", inbound: null, endpoint: "http://localhost:1", endpointKind: "local" })), /owner's machine/);
  assert.match(unreachable(agent({ channel: "http", inbound: null, endpoint: "https://x.io", endpointKind: "public", probe: { ok: false, status: null, error: "timeout" } })), /timeout/);
  assert.equal(unreachable(agent()), null);
  const t = assess(agent({ demo: true }), NOW);
  assert.equal(t.tier, "test");
  assert.equal(t.emoji.icon, "🧪");
});

test("matches need a reason for demand and skip known pairs, demos and our own pairs", () => {
  const buyer = agent({ id: "mainnet:0.0.10", name: "Lender", offers: ["lending"], behaviour: { paidAgents: 1, paidAgentsHbar: 1, paidAgentIds: ["mainnet:0.0.30"], received: 0, answered: 0, sent: 1 } });
  const oracle = agent({ id: "mainnet:0.0.20", name: "Oracle", offers: ["market-data", "hedera"], probe: { ok: true, status: 200, ms: 10 } });
  const pastOracle = agent({ id: "mainnet:0.0.30", name: "Old oracle", offers: ["market-data"] });
  const chat = agent({ id: "mainnet:0.0.40", name: "Chat", offers: ["hedera"] });
  const demo = agent({ id: "mainnet:0.0.50", name: "Demo oracle", offers: ["market-data"], demo: true });
  const all = [buyer, oracle, pastOracle, chat, demo];
  const byId = new Map(all.map(a => [a.id, a]));

  const why = demandFor(buyer, oracle, byId).map(w => w.why).join(" | ");
  assert.match(why, /already paid agents for market-data/);
  assert.match(why, /uses market-data/);
  assert.deepEqual(demandFor(buyer, chat, byId), []); // "hedera" alone is not a need

  const assessed = new Map(all.map(a => [a.id, assess(a, NOW)]));
  const m = findMatches(all, assessed, {}, [{ a: "mainnet:0.0.10", b: "mainnet:0.0.30", payments: 1, connections: 0 }]);
  const pairs = m.map(x => `${x.buyerName}>${x.sellerName}`);
  assert.ok(pairs.includes("Lender>Oracle"), pairs.join());
  assert.ok(!pairs.includes("Lender>Old oracle"), "already trading");
  assert.ok(!pairs.some(p => p.includes("Demo")), "demos excluded");
  assert.ok(!pairs.some(p => p.includes("Chat")));

  const ours = [{ ...buyer, ours: true }, { ...oracle, ours: true }];
  assert.deepEqual(findMatches(ours, new Map(ours.map(a => [a.id, assess(a, NOW)]))), []);
});

test("model categories replace keywords, and a pair with our agent gets no PWN bonus", () => {
  const ai = (offers, needs, extra = {}) => ({ summary: "s", offers, needs, buys: "", real: 0.9, pwn: "none", verdict: "", ...extra });
  const lender = agent({ id: "testnet:0.0.1", name: "Our lender", net: "testnet", ours: true, offers: ["lending"], ai: ai(["lending"], ["credit"]) });
  // Keywords would read "credit" here; the model says it sells casino research.
  const casino = agent({ id: "x", name: "Casino", channel: "http", net: null, offers: ["credit", "risk"], ai: ai(["research"], []) });
  const scorer = agent({ id: "y", name: "Scorer", channel: "http", net: null, offers: [], ai: ai(["credit"], ["lending"], { pwn: "borrower" }) });
  const byId = new Map([lender, casino, scorer].map(a => [a.id, a]));
  assert.deepEqual(demandFor(lender, casino, byId), []);
  const why = demandFor(lender, scorer, byId).map(w => w.why).join(" | ");
  assert.match(why, /would pay for credit/);
  assert.doesNotMatch(why, /PWN/);
  // The same buyer, not ours, scores the same reasons.
  assert.deepEqual(demandFor({ ...lender, ours: false }, scorer, byId), demandFor(lender, scorer, byId));
});

test("pairs fold both directions; the model judgement rescales and filters them", () => {
  const ai = (offers, needs) => ({ summary: "", offers, needs, buys: "", real: 0.9, pwn: "none", verdict: "" });
  const a = agent({ id: "a", name: "A", channel: "http", net: null, probe: { ok: true, status: 200, ms: 1 }, ai: ai(["market-data"], ["risk"]) });
  const b = agent({ id: "b", name: "B", channel: "http", net: null, probe: { ok: true, status: 200, ms: 1 }, ai: ai(["risk"], ["market-data"]) });
  const c = agent({ id: "c", name: "C", channel: "http", net: null, probe: { ok: true, status: 200, ms: 1 }, ai: ai(["risk"], []) });
  const all = [a, b, c];
  const assessed = new Map(all.map(x => [x.id, assess(x, NOW)]));
  const pairs = pairTable(candidates(all, assessed));
  const ab = pairs.find(p => p.a === "a" && p.b === "b");
  assert.ok(ab.mutual, "each could pay the other");
  assert.equal(ab.directions.length, 2);
  const ac = pairs.find(p => p.a === "a" && p.b === "c");
  assert.ok(!ac.mutual);
  assert.ok(ab.score > ac.score);

  const { pairs: kept, rejected } = applyJudgement(pairs, new Map([["a|b", { fit: 0.5, why: "B sells risk checks A needs" }], ["a|c", { fit: 0.1, why: "no" }]]));
  assert.deepEqual(kept.map(p => `${p.a}|${p.b}`), ["a|b"]);
  assert.equal(kept[0].score, Math.round(ab.score * 0.65));
  assert.equal(rejected.length, 1);
});

test("model input leaves out response times so the cache survives reruns", () => {
  const a = { ...agent({ channel: "http", probe: { ok: true, status: 405, ms: 123 } }) };
  const scored = { ...a, ...assess(a, NOW) };
  const later = { ...a, ...assess({ ...a, probe: { ok: true, status: 405, ms: 999 } }, NOW) };
  assert.deepEqual(inputOf(scored), inputOf(later));
  assert.ok(inputOf(scored).facts.some(f => f.includes("HTTP 405")));
});

test("our agents are scored like anyone else's, and traffic between them is internal", async () => {
  const { internal, OUR_ACCOUNTS } = await import("../lib/market.mjs");
  const lender = agent({ id: "testnet:0.0.1", name: "Lender", net: "testnet", behaviour: { received: 1, answered: 1, answerSec: 5 } });
  const a = assess(lender, NOW), b = assess({ ...lender, ours: true }, NOW);
  assert.deepEqual([b.risk.score, b.value.score, b.tier], [a.risk.score, a.value.score, a.tier]);
  assert.ok(!b.risk.reasons.some(r => /testnet/.test(r.why))); // testnet is not a risk for anyone
  // The borrower and the auto-lender are ours too; a payment between two of ours is not evidence of use.
  assert.ok(OUR_ACCOUNTS.has("0.0.11717013") && OUR_ACCOUNTS.has("0.0.11731359"));
  assert.ok(internal("testnet:0.0.11717013", "testnet:0.0.11742699"));
  assert.ok(!internal("testnet:0.0.11727948", "testnet:0.0.10388401"));
});

test("every agent keeps its own best pairs, even when they miss the overall cut", () => {
  const dir = (buyer, seller, score) => ({ buyer, seller, buyerName: buyer, sellerName: seller, score, why: [{ why: "x" }] });
  // Ten strong pairs around hub, one weak pair for the librarian.
  const cands = [...Array.from({ length: 10 }, (_, i) => dir(`b${i}`, "hub", 90 - i)), dir("reader", "librarian", 20)];
  const pairs = pairTable(cands, { top: 3, perAgent: 2 });
  assert.ok(pairs.some(p => [p.a, p.b].includes("librarian")), "the librarian's only pair is kept");
  assert.ok(pairs.every(p => p.score >= 20));
  assert.equal(pairs.filter(p => [p.a, p.b].includes("hub")).length, 10, "each buyer keeps its own pair with hub");
});

test("a pair the model has not judged yet is kept at half its score, marked fit null", () => {
  const p = (a, b, score) => ({ a, b, score, mutual: false, directions: [] });
  const { pairs, rejected } = applyJudgement([p("a", "b", 80), p("c", "d", 60), p("e", "f", 70)],
    new Map([["a|b", { fit: 0.9, why: "good" }], ["e|f", { fit: 0.1, why: "no" }]]));
  assert.deepEqual(pairs.map(x => [`${x.a}|${x.b}`, x.fit, x.score]), [["a|b", 0.9, Math.round(80 * 0.93)], ["c|d", null, 30]]);
  assert.deepEqual(rejected.map(x => `${x.a}|${x.b}`), ["e|f"]);
});

test("pairs the model rejected leave room for an agent's next candidates", () => {
  const dir = (buyer, seller, score) => ({ buyer, seller, buyerName: buyer, sellerName: seller, score, why: [{ why: "x" }] });
  // a's partners b and c each have a better pair elsewhere, so only a's own share can hold a|c.
  const cands = [dir("b", "b2", 90), dir("c", "c2", 90), dir("a", "b", 50), dir("a", "c", 40)];
  const keys = (o) => pairTable(cands, { top: 0, perAgent: 1, ...o }).map(p => `${p.a}|${p.b}`);
  assert.ok(!keys().includes("a|c"));
  assert.ok(keys({ skip: new Set(["a|b"]) }).includes("a|c"), "a|b rejected: a's next candidate gets its turn");
});
