import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateRequest, fixedInterestBaseUnits, formatBaseUnits, parseModelDecision, policyFromEnv, priceCollateralUsd } from "../lib/agent-policy.mjs";
import { appendJsonl, eip191Payload, loadCheckpoint, saveCheckpoint } from "../lib/agent-store.mjs";

const policy = policyFromEnv({
  AGENT_MIN_CREDIT: "1", AGENT_MAX_CREDIT: "20",
  AGENT_MIN_DURATION_SEC: "600", AGENT_MAX_DURATION_SEC: "604800",
  AGENT_MIN_APR: "10", AGENT_MAX_APR: "60", AGENT_DEFAULT_APR: "24", AGENT_MAX_LTV: "50",
  AGENT_OFFER_VALID_SEC: "3600", AGENT_POLL_SEC: "20", AGENT_MAX_OFFERS_PER_TICK: "3",
});

test("fixed interest is prorated and rounded up", () => {
  assert.equal(fixedInterestBaseUnits("10", 6, "10", 365 * 24 * 60 * 60), 1_000_000n);
  assert.equal(fixedInterestBaseUnits("10", 6, "10", 365 * 24 * 60 * 60 - 1), 1_000_000n);
  assert.equal(fixedInterestBaseUnits("2", 6, "10", 86400), 548n);
});

test("formatBaseUnits never uses floating point", () => {
  assert.equal(formatBaseUnits(1_234_567n, 6), "1.234567");
  assert.equal(formatBaseUnits(1n, 6), "0.000001");
  assert.equal(formatBaseUnits("123", 0), "123");
});

test("policy validation rejects inverted limits", () => {
  assert.throws(() => policyFromEnv({ AGENT_MIN_APR: "61" }), /at least minAprPercent/);
  assert.throws(() => policyFromEnv({ AGENT_MAX_LTV: "0" }), /greater than 0/);
});

test("evaluateRequest accepts a request within all limits", () => {
  const result = evaluateRequest({
    want: {
      credit: { symbol: "USDC", amount: "2" },
      collateral: { symbol: "WHBAR", amount: "60" },
      maxInterest: "0.1", durationSec: 86400,
    },
  }, policy, { priceUsd: 0.2, aprPercent: 10, maxLtvPercent: 50 });
  assert.equal(result.ok, true);
  assert.equal(result.fixedInterest, "0.000548");
  assert.ok(result.ltvPercent <= 50);
});

test("evaluateRequest rejects over-LTV, oversized, and over-interest requests", () => {
  const base = { want: { credit: { symbol: "USDC", amount: "2" }, collateral: { symbol: "WHBAR", amount: "60" }, maxInterest: "1", durationSec: 86400 } };
  assert.match(evaluateRequest(base, policy, { priceUsd: 0.01 }).reason, /LTV/);
  assert.match(evaluateRequest({ want: { ...base.want, credit: { symbol: "USDC", amount: "21" } } }, policy, { priceUsd: 10 }).reason, /maximum/);
  assert.match(evaluateRequest({ want: { ...base.want, maxInterest: "0.000001" } }, policy, { priceUsd: 0.2 }).reason, /exceeds request cap/);
});

test("model decisions are parsed and bounded independently of policy", () => {
  const decision = parseModelDecision('{"aprPercent":20,"maxLtvPercent":40,"rationale":"ok"}');
  assert.equal(decision.aprPercent, 20);
  const request = { want: { credit: { symbol: "USDC", amount: "2" }, collateral: { symbol: "WHBAR", amount: "60" }, maxInterest: "1", durationSec: 86400 } };
  assert.equal(evaluateRequest(request, policy, { priceUsd: 1, aprPercent: 61 }).ok, false);
  assert.equal(evaluateRequest(request, policy, { priceUsd: 1, maxLtvPercent: 51 }).ok, false);
  assert.throws(() => parseModelDecision("not json"), /valid JSON/);
  assert.throws(() => parseModelDecision('{"aprPercent":"20","maxLtvPercent":40,"rationale":"x"}'), /finite number/);
});

test("price source supports manual override and remote fetch", async () => {
  const manual = await priceCollateralUsd({ collateralSymbol: "WHBAR", env: { AGENT_COLLATERAL_PRICE_USD: "0.25" } });
  assert.deepEqual(manual, { priceUsd: 0.25, source: "manual" });
  const remote = await priceCollateralUsd({
    collateralSymbol: "WHBAR", env: {},
    fetchImpl: async () => ({ ok: true, json: async () => ({ "hedera-hashgraph": { usd: 0.31 } }) }),
  });
  assert.equal(remote.priceUsd, 0.31);
  await assert.rejects(() => priceCollateralUsd({ collateralSymbol: "tCOL", env: {} }), /manual USD price/);
});

test("checkpoint state round-trips and deduplicates", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-state-"));
  try {
    const file = join(dir, "state.json");
    const state = loadCheckpoint(file);
    state.repliedRequests.add(7);
    state.loans["pending:0xabc"] = { proposalHash: "0xabc" };
    saveCheckpoint(file, state);
    const loaded = loadCheckpoint(file);
    assert.deepEqual([...loaded.repliedRequests], [7]);
    assert.deepEqual(loaded.loans["pending:0xabc"], { proposalHash: "0xabc" });

    writeFileSync(file, "{");
    assert.throws(() => loadCheckpoint(file), SyntaxError);
    appendJsonl(join(dir, "ledger.jsonl"), { hello: "world" });
    assert.equal(readFileSync(join(dir, "ledger.jsonl"), "utf8"), '{"hello":"world"}\n');
    const payload = JSON.parse(eip191Payload({ v: 1, type: "t", at: "now", event: { x: 1 } }));
    assert.deepEqual(payload, { v: 1, type: "t", at: "now", event: { x: 1 } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
