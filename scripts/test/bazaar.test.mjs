import test from "node:test";
import assert from "node:assert/strict";
import { fetchBazaar, listingOf, sellersFrom, sellerName } from "../lib/bazaar.mjs";
import { listedCall } from "../lib/agent-index.mjs";

const item = (resource, over = {}) => ({
  resource, type: "http", x402Version: 2, description: "oracle7.lien.eth: price and volatility snapshot", lastUpdated: "2026-12-05T10:00:00Z",
  accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.429274", amount: "10000", payTo: "0.0.500" },
    { scheme: "exact", network: "hedera:mainnet", asset: "0.0.456858", amount: "10000", payTo: "0.0.900" }],
  extensions: { bazaar: { info: { input: { type: "http", method: "post", body: { pair: "HBAR/USDC" } } } } },
  ...over,
});
const NOW = Date.parse("2026-12-05T12:00:00Z");

test("a Bazaar item becomes one listing per network, with method, example and USD price", () => {
  const t = listingOf(item("https://a.example/quote"), "testnet");
  assert.deepEqual([t.payTo, t.method, t.priceUsd, t.example.pair], ["0.0.500", "POST", 0.01, "HBAR/USDC"]);
  assert.equal(listingOf(item("https://a.example/quote"), "mainnet").payTo, "0.0.900");
  assert.equal(listingOf(item("https://a.example/quote", { accepts: [] }), "testnet"), null);
});

test("fetchBazaar pages until the total", async () => {
  const pages = [];
  const fetchImpl = async (url) => {
    const offset = Number(new URL(url).searchParams.get("offset"));
    pages.push(offset);
    const all = Array.from({ length: 130 }, (_, i) => item(`https://s${i}.example/x`));
    return { ok: true, json: async () => ({ items: all.slice(offset, offset + 100), pagination: { total: 130 } }) };
  };
  assert.equal((await fetchBazaar("testnet", { base: "http://b", fetchImpl })).length, 130);
  assert.deepEqual(pages, [0, 100]);
});

test("sellers group by payTo and flag localhost, duplicate and stale listings", () => {
  const ls = [
    item("https://pub.example/v1/price"), item("http://127.0.0.1:4021/v1/price"), item("https://copy.example/v1/price", { description: "copy" }),
  ].map(i => listingOf(i, "testnet"));
  const [s] = sellersFrom(ls, { now: NOW });
  assert.equal(s.listings.length, 3);
  assert.equal(s.endpoint, "https://pub.example/v1/price");
  const ids = s.findings.map(f => f.id);
  assert.ok(ids.includes("bazaar-localhost") && ids.includes("bazaar-duplicates"));
  assert.equal(s.findings.find(f => f.id === "bazaar-localhost").severity, "medium");

  const [only] = sellersFrom([listingOf(item("http://localhost:3000/x", { lastUpdated: "2026-11-01T00:00:00Z" }), "testnet")], { now: NOW });
  assert.equal(only.endpoint, null);
  assert.equal(only.findings.find(f => f.id === "bazaar-localhost").severity, "high");
  assert.ok(only.findings.some(f => f.id === "bazaar-stale"));
});

test("seller names come from the description, a readable host, or the description's first words", () => {
  const s = (description, url) => ({ description, endpoint: url, listings: [{ resource: url }], payTo: "0.0.1" });
  assert.equal(sellerName(s("kopi.alih.eth: HBAR risk brief", "https://alih-sooty.vercel.app/kopi")), "kopi.alih.eth");
  assert.equal(sellerName(s("OpenAI-compatible chat completion", "https://api.rhizo.reza.dev/v1/chat")), "rhizo.reza.dev");
  assert.equal(sellerName(s("One Sealcell Hedera DeFi snapshot", "https://da2e2808fc5ae0583f5882963ab8665bf80e6d71-8080.dstack.phala.network/x")), "One Sealcell Hedera DeFi");
});

test("a listing is called the way it says: GET example as query, POST example as body", () => {
  assert.deepEqual(listedCall({ resource: "https://a.example/q", method: "GET", example: { pair: "HBAR/USDC" } }),
    { url: "https://a.example/q?pair=HBAR%2FUSDC", method: "GET" });
  assert.deepEqual(listedCall({ resource: "https://a.example/q", method: "POST", example: { q: 1 } }), { url: "https://a.example/q", method: "POST", body: { q: 1 } });
  assert.deepEqual(listedCall({ resource: "https://a.example/q", method: null }), { url: "https://a.example/q", method: "GET", body: undefined });
});
