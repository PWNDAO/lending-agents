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
