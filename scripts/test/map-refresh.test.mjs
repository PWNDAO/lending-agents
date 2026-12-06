import test from "node:test";
import assert from "node:assert/strict";
import { mapRefresher } from "../lib/map-refresh.mjs";
import { blindSide, unblind } from "../lib/agent-classify.mjs";

const clock = (t = Date.parse("2026-12-06T10:00:00Z")) => ({ now: () => t, add: (ms) => { t += ms; } });

test("requests in quick succession start one build; the next waits for the gap", async () => {
  const c = clock(), calls = [];
  const r = mapRefresher({ now: c.now, minGapMs: 15 * 60e3, build: async (o) => { calls.push(o); return { classify: { costUsd: 0.01 }, judge: { costUsd: 0.02 } }; } });
  assert.equal(r.request("a").started, true);
  assert.equal(r.request("b").started, false); // running
  await r.done();
  const t = r.request("c");
  assert.equal(t.started, false);
  assert.equal(t.nextAt, Date.parse("2026-12-06T10:15:00Z"));
  c.add(15 * 60e3);
  assert.equal(r.request("d").started, true);
  await r.done();
  assert.equal(calls.length, 2);
  assert.equal(r.state().spentUsd, 0.06);
});

test("past the daily budget a build asks the model nothing; a new UTC day resets it", async () => {
  const c = clock(), calls = [];
  const r = mapRefresher({ now: c.now, minGapMs: 0, dailyUsd: 0.05, limits: { agents: 3, pairs: 5 },
    build: async (o) => { calls.push(o); return { classify: { costUsd: 0.04 }, judge: { costUsd: 0.02 } }; } });
  r.request(); await r.done();
  r.request(); await r.done();
  assert.deepEqual(calls.map(o => o.offline), [false, true]);
  assert.deepEqual(calls[0].limits, { agents: 3, pairs: 5 });
  c.add(24 * 3600e3);
  r.request(); await r.done();
  assert.equal(calls[2].offline, false);
});

test("a failed build is reported and does not block the next one", async () => {
  const c = clock();
  const r = mapRefresher({ now: c.now, minGapMs: 0, build: async () => { throw new Error("mirror node down"); } });
  r.request(); await r.done();
  assert.equal(r.state().lastError, "mirror node down");
  assert.equal(r.request().started, true);
  await r.done();
});

test("the pair judge sees no names and no PWN; its A and B become the names again", () => {
  const a = { name: "PWN USDC Lender", ai: { summary: "Lends USDC through PWN v1.3 loans", buys: "PWN USDC Lender buys price data" } };
  const b = { name: "kopi.alih.eth", bio: "kopi.alih.eth: HBAR risk brief" };
  const names = [a.name, b.name];
  assert.deepEqual(blindSide(a, names), { does: "Lends USDC through v1.3 loans", buys: "A buys price data", description: "", facts: [] });
  assert.equal(blindSide(b, names).does, "B: HBAR risk brief");
  assert.equal(blindSide(b, names).description, "B: HBAR risk brief");
  // With a profile the judge sees offers, needs and seeks (inferred ones marked), and only behaviour facts.
  const c = { name: "PWN Matchmaker", bio: "PWN Matchmaker maps agents", ai: { summary: "Maps agents", profile: {
    offers: [{ what: "Partner discovery for agents", source: "stated" }], needs: [], seeks: [{ what: "Agents that pay for introductions", source: "inferred" }] } },
    value: { reasons: [{ why: "answered 3 of 3 connection requests, median 4s" }, { why: "holds 50 HBAR" }] } };
  const side = blindSide(c, [c.name, "x"]);
  assert.deepEqual(side.seeks, ["Agents that pay for introductions (inferred)"]);
  assert.equal(side.description, "A maps agents");
  assert.deepEqual(side.facts, ["answered 3 of 3 connection requests, median 4s"]);
  assert.equal(unblind("A could pay B for a brief", a, b), "PWN USDC Lender could pay kopi.alih.eth for a brief");
});

test("an agent asked about goes into the next build, also when the request could not start one", async () => {
  const c = clock(), calls = [];
  const r = mapRefresher({ now: c.now, minGapMs: 15 * 60e3, build: async (o) => { calls.push(o.prefer); return {}; } });
  r.request("a", { agent: "x" }); await r.done();
  assert.equal(r.request("b", { agent: "y" }).started, false);
  c.add(15 * 60e3);
  r.request("schedule"); await r.done();
  assert.deepEqual(calls, [["x"], ["y"]]);
});
