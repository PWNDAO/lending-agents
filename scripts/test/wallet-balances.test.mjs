import test from "node:test";
import assert from "node:assert/strict";
import { backingProblem, fmt, lendCapacity, units } from "../lib/wallet-balances.mjs";

// The rule must match planLend in borrower-app/src/lib/lend.ts, or an agent sizes an offer the page then refuses.
const wallet = (o = {}) => ({ tinybars: 0n, usdc: { associated: true, balance: 0n }, whbar: 0n, ...o });

test("USDC capacity is the USDC balance", () => {
	assert.equal(lendCapacity(wallet({ usdc: { associated: true, balance: 499_993n } }), "USDC").max, 499_993n);
});

test("unassociated USDC backs nothing", () => {
	const c = lendCapacity(wallet({ usdc: { associated: false, balance: 0n } }), "USDC");
	assert.equal(c.max, 0n);
	assert.match(c.note, /not associated/);
});

test("HBAR capacity is WHBAR plus HBAR above the 5 HBAR fee reserve", () => {
	assert.equal(lendCapacity(wallet({ tinybars: 100n * 10n ** 8n, whbar: 10n * 10n ** 8n }), "HBAR").max, 105n * 10n ** 8n);
	assert.equal(lendCapacity(wallet({ tinybars: 3n * 10n ** 8n }), "HBAR").max, 0n);
});

test("reproduces the page's refusal for the screenshot case: 0.499993 USDC against a limit of 10", () => {
	const b = wallet({ usdc: { associated: true, balance: 499_993n } });
	assert.match(backingProblem(b, "USDC", "10"), /at most 0\.499993 USDC but the offer promises 10/);
	assert.equal(backingProblem(b, "USDC", "0.4"), null);
	assert.equal(backingProblem(b, "USDC", "0.499993"), null);
});

test("decimal helpers round-trip", () => {
	assert.equal(fmt(499_993n, 6), "0.499993");
	assert.equal(fmt(10n ** 8n, 8), "1");
	assert.equal(units("0.5", 6), 500_000n);
	assert.equal(units("10", 8), 10n ** 9n);
});
