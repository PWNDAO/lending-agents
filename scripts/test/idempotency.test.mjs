import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { idempotency } from "../lib/idempotency.mjs";

// A fake paid route: counts runs, marks responses as paid unless ?unpaid, can be slow.
async function server() {
  let runs = 0;
  const app = express();
  app.use(express.json());
  app.post("/r", idempotency(), async (req, res) => {
    runs++;
    if (req.query.slow) await new Promise(r => setTimeout(r, 200));
    if (!req.query.unpaid) res.set("PAYMENT-RESPONSE", "settled-" + runs);
    res.json({ n: runs, echo: req.body });
  });
  const s = app.listen(0);
  const url = `http://127.0.0.1:${s.address().port}/r`;
  const post = (body, headers = {}, q = "") => fetch(url + q, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { post, runs: () => runs, close: () => s.close() };
}

test("a repeated Idempotency-Key replays the paid response without running again", async () => {
  const s = await server();
  const a = await s.post({ x: 1 }, { "idempotency-key": "k1" });
  const b = await s.post({ x: 1 }, { "idempotency-key": "k1" });
  assert.equal(b.headers.get("idempotency-replayed"), "true");
  assert.equal(b.headers.get("payment-response"), a.headers.get("payment-response"));
  assert.deepEqual(await b.json(), await a.json());
  assert.equal(s.runs(), 1);
  s.close();
});

test("same key with another body is 422; a resent PAYMENT-SIGNATURE replays too", async () => {
  const s = await server();
  await s.post({ x: 1 }, { "idempotency-key": "k2" });
  assert.equal((await s.post({ x: 2 }, { "idempotency-key": "k2" })).status, 422);
  await s.post({ y: 1 }, { "payment-signature": "sig-abc" });
  const r = await s.post({ y: 1 }, { "payment-signature": "sig-abc" });
  assert.equal(r.headers.get("idempotency-replayed"), "true");
  assert.equal(s.runs(), 2);
  s.close();
});

test("unpaid responses are not stored; a concurrent duplicate gets 409", async () => {
  const s = await server();
  await s.post({ z: 1 }, { "idempotency-key": "k3" }, "?unpaid=1");
  const again = await s.post({ z: 1 }, { "idempotency-key": "k3" });
  assert.equal(again.headers.get("idempotency-replayed"), null);
  const [p1, p2] = await Promise.all([s.post({ w: 1 }, { "idempotency-key": "k4" }, "?slow=1"), s.post({ w: 1 }, { "idempotency-key": "k4" }, "?slow=1")]);
  assert.deepEqual([p1.status, p2.status].sort(), [200, 409]);
  s.close();
});

// A PAYMENT-SIGNATURE header as x402 clients send it: base64 JSON, with the payment-identifier extension when given.
const signed = (nonce, id) => Buffer.from(JSON.stringify({ x402Version: 2, payload: { nonce },
  ...(id && { extensions: { "payment-identifier": { info: { required: false, id } } } }) })).toString("base64");

test("a fresh payment with the same payment-identifier replays the first answer; another body is 422", async () => {
  const s = await server();
  const id = "pay_retry_0123456789abcdef";
  const a = await s.post({ q: 1 }, { "payment-signature": signed("first", id) });
  const b = await s.post({ q: 1 }, { "payment-signature": signed("second", id) });
  assert.equal(b.headers.get("idempotency-replayed"), "true");
  assert.equal(b.headers.get("payment-response"), a.headers.get("payment-response"));
  assert.equal(s.runs(), 1);
  assert.equal((await s.post({ q: 2 }, { "payment-signature": signed("third", id) })).status, 422);
  s.close();
});

test("an invalid payment-identifier is ignored, so a fresh payment runs again", async () => {
  const s = await server();
  await s.post({ q: 1 }, { "payment-signature": signed("first", "short") });
  const b = await s.post({ q: 1 }, { "payment-signature": signed("second", "short") });
  assert.equal(b.headers.get("idempotency-replayed"), null);
  assert.equal(s.runs(), 2);
  s.close();
});
