import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { auditSeller, termsFindings } from "../lib/x402-audit.mjs";
import { adviceTips } from "../lib/matchmaker.mjs";

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const terms = (over = {}) => ({
  x402Version: 2, resource: { url: "x", description: "Loan options from live PWN offers on Hedera testnet, with LTV and APR." },
  accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.429274", amount: "10", payTo: "0.0.100" },
    { scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "2000", payTo: "0.0.100" }],
  extensions: { "payment-identifier": { info: { required: false } }, bazaar: { info: { input: { example: { q: 1 } } } } },
  ...over,
});

// One local server plays the seller and the mirror node. accounts: id -> { key, memo, usdc, autoAssoc }.
async function world({ seller, accounts = {} }) {
  const app = express();
  app.use(express.json());
  seller(app);
  app.get("/api/v1/accounts/:id", (req, res) => {
    const a = accounts[req.params.id];
    if (!a) return res.status(404).json({});
    res.json({ key: a.key === false ? null : { _type: "ECDSA_SECP256K1" }, balance: { balance: 10e8 }, memo: a.memo ?? "", max_automatic_token_associations: a.autoAssoc ?? 0 });
  });
  app.get("/api/v1/accounts/:id/tokens", (req, res) => res.json({ tokens: accounts[req.params.id]?.usdc === false ? [] : [{ token_id: req.query["token.id"], balance: 0 }] }));
  const s = app.listen(0);
  const base = `http://127.0.0.1:${s.address().port}`;
  const audit = (path, opts = {}) => auditSeller({ url: base + path, mirror: () => base, timeoutMs: 3000, ...opts });
  return { audit, close: () => s.close() };
}
const ids = (r) => r.findings.map(f => f.id);

test("a well-configured seller has nothing to fix", async () => {
  const w = await world({
    seller: (app) => { app.post("/paid", (req, res) => res.status(402).set("PAYMENT-REQUIRED", b64(terms())).json({})); app.get("/llms.txt", (req, res) => res.type("text/plain").send("# Seller")); },
    accounts: { "0.0.100": { memo: "hcs-11:hcs://1/0.0.200" } },
  });
  const r = await w.audit("/paid");
  assert.equal(r.method, "POST"); // GET 404 -> POST
  assert.equal(r.status, 402);
  assert.deepEqual(ids(r), []);
  w.close();
});

test("missing extensions, a hollow unassociated payTo and no docs are found, high first", async () => {
  const w = await world({
    seller: (app) => app.post("/paid", (req, res) => res.status(402).set("PAYMENT-REQUIRED", b64(terms({ extensions: {}, accepts: [terms().accepts[0]] }))).json({})),
    accounts: { "0.0.100": { key: false, usdc: false } },
  });
  const r = await w.audit("/paid");
  for (const id of ["hollow-payto", "not-associated", "payment-identifier", "bazaar", "no-hbar-option", "no-identity", "no-docs"]) assert.ok(ids(r).includes(id), id);
  assert.deepEqual(r.findings.map(f => f.severity), [...r.findings.map(f => f.severity)].sort((a, b) => ["high", "medium", "low"].indexOf(a) - ["high", "medium", "low"].indexOf(b)));
  assert.equal(r.findings[0].severity, "high");
  w.close();
});

test("400 before payment, a wrong listed method and a missing payTo", async () => {
  const w = await world({
    seller: (app) => {
      app.post("/strict", (req, res) => res.status(400).json({ error: "model is required" }));
      app.post("/post-only", (req, res) => res.status(402).set("PAYMENT-REQUIRED", b64(terms({ accepts: [{ ...terms().accepts[0], payTo: "0.0.999" }] }))).json({}));
      app.get("/post-only", (req, res) => res.status(405).end());
    },
  });
  assert.ok(ids(await w.audit("/strict", { method: "POST", docs: false })).includes("validates-before-402"));
  const r = await w.audit("/post-only", { method: "GET", docs: false });
  assert.equal(r.status, 402);
  assert.ok(ids(r).includes("wrong-method"));
  assert.ok(ids(r).includes("payto-missing"));
  w.close();
});

test("terms: v1 bodies, empty accepts and short descriptions", () => {
  const ids = (f) => f.map(x => x.id);
  assert.ok(ids(termsFindings({ x402Version: 1, via: "body", accepts: terms().accepts })).includes("x402-v1"));
  assert.deepEqual(ids(termsFindings({ x402Version: 2, via: "header", accepts: [] })), ["no-accepts"]);
  assert.ok(ids(termsFindings({ ...terms({ resource: { description: "Scan" } }), via: "header" })).includes("description"));
});

test("advice puts x402 fixes that break a sale before profile tips", () => {
  const agent = { bio: "", channel: "http", behaviour: {}, risk: { reasons: [] }, net: "mainnet",
    audit: [{ id: "hollow-payto", severity: "high", fix: "HOLLOW" }, { id: "no-docs", severity: "low", fix: "DOCS" }] };
  const tips = adviceTips(agent);
  assert.equal(tips[0], "HOLLOW");
  assert.ok(tips.includes("DOCS"));
});

test("a seller that does not answer the first call (a cold start) is asked once more before it is unreachable", async () => {
  let calls = 0;
  const w = await world({
    seller: (app) => app.get("/price", (req, res) => { if (++calls === 1) return; res.status(402).set("PAYMENT-REQUIRED", b64(terms())).json({}); }),
    accounts: { "0.0.100": { memo: "hcs-11:hcs://1/0.0.200" } },
  });
  const r = await w.audit("/price", { method: "GET", timeoutMs: 300, docs: false });
  assert.equal(r.status, 402);
  assert.ok(!ids(r).includes("unreachable"));
  assert.equal(calls, 2);
  w.close();
});
