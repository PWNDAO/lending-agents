import test from "node:test";
import assert from "node:assert/strict";
import { estimateInputTokens, priceChat, tierFor } from "../lib/llm-pricing.mjs";

const model = { id: "m/cheap", prompt: 0.02e-6, completion: 0.2e-6, context: 100_000, maxOutput: 8192, tiers: [] };
const models = new Map([[model.id, model], ["m/long", { ...model, id: "m/long", tiers: [{ minPrompt: 1000, prompt: 1e-6, completion: 2e-6 }] }]]);
const opts = { defaultModel: "m/cheap", margin: 1.3, minAtomic: 10n, maxTokensCap: 16384 };
const msgs = [{ role: "user", content: "hello" }];

test("price scales with max_tokens and has a floor", () => {
  const small = priceChat({ messages: msgs, max_tokens: 10 }, models, opts);
  const big = priceChat({ messages: msgs, max_tokens: 8000 }, models, opts);
  assert.equal(small.atomic, 10n); // tiny request hits the 0.00001 USDC floor
  assert.ok(big.atomic > small.atomic);
  const expected = Math.ceil((big.inputTokens * model.prompt + 8000 * model.completion) * 1.3 * 1e6);
  assert.equal(big.atomic, BigInt(expected));
});

test("same body prices the same (the paid retry must match the 402)", () => {
  const body = { messages: msgs, max_tokens: 4000, temperature: 0.1 };
  assert.equal(priceChat(body, models, opts).atomic, priceChat(structuredClone(body), models, opts).atomic);
});

test("max_tokens is clamped to the model and the cap; provider price is bounded", () => {
  const r = priceChat({ messages: msgs, max_tokens: 50_000 }, models, opts);
  assert.equal(r.maxTokens, 8192);
  assert.equal(r.body.max_tokens, 8192);
  assert.deepEqual(r.body.provider.max_price, { prompt: model.prompt * 1e6, completion: model.completion * 1e6 });
});

test("long prompts use the higher price tier", () => {
  assert.deepEqual(tierFor(models.get("m/long"), 10), { prompt: model.prompt, completion: model.completion });
  assert.deepEqual(tierFor(models.get("m/long"), 5000), { prompt: 1e-6, completion: 2e-6 });
});

test("unsupported requests are rejected before payment", () => {
  assert.equal(priceChat({ messages: [] }, models, opts).status, 400);
  assert.match(priceChat({ messages: msgs, stream: true }, models, opts).error, /streaming/);
  assert.match(priceChat({ messages: msgs, model: "nope" }, models, opts).error, /unknown/);
  assert.match(priceChat({ messages: msgs, n: 3 }, models, opts).error, /n must be 1/);
  assert.match(priceChat({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }] }, models, opts).error, /text/);
  assert.ok(estimateInputTokens(msgs) > 0);
});
