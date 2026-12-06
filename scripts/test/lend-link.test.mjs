import test from "node:test";
import assert from "node:assert/strict";
import { lendLink } from "../lib/lend-link.mjs";

// The UI parses its own query keys; if the builder and the page ever disagree, a generated link silently keeps the
// form's defaults instead of the agent's terms, and the human publishes an offer nobody chose.
const APP = "https://gateway.example/ui";
const terms = { credit: "HBAR", collateral: "USDC", perCredit: "10", min: "1", limit: "1", apr: "15", days: "3" };

const queryOf = (url) => new URLSearchParams(url.split("#/lend?")[1]);

test("emits exactly the keys the lend page reads", () => {
	const { url } = lendLink(terms, { appUrl: APP });
	const q = queryOf(url);
	// These are the names in routes/lend/+page.svelte: credit, collateral, perCredit, min, limit, apr, days, validHours.
	assert.deepEqual([...q.keys()].sort(), ["apr", "collateral", "credit", "days", "limit", "min", "perCredit", "validHours"]);
	assert.equal(q.get("credit"), "HBAR");
	assert.equal(q.get("collateral"), "USDC");
	assert.equal(q.get("perCredit"), "10");
	assert.equal(q.get("apr"), "15");
});

test("puts the query inside the hash, because the app is hash-routed", () => {
	const { url } = lendLink(terms, { appUrl: APP });
	assert.ok(url.startsWith(`${APP}/#/lend?`), url);
	// A query before the hash would be lost: the page reads page.url.hash.split('?')[1].
	assert.equal(new URL(url).search, "");
});

test("HBAR and WHBAR are the same choice, since the page maps one to the other", () => {
	const a = lendLink({ ...terms, credit: "HBAR" }, { appUrl: APP });
	const b = lendLink({ ...terms, credit: "WHBAR" }, { appUrl: APP });
	assert.equal(queryOf(a.url).get("credit"), queryOf(b.url).get("credit"));
});

test("refuses terms the contract or the form would reject", () => {
	// The messages come from the shared validator (scripts/lib/lend-terms.mjs), so they name the field, not the URL key.
	const bad = (over, re) => assert.match(String(lendLink({ ...terms, ...over }, { appUrl: APP }).error), re);
	bad({ perCredit: "x" }, /Collateral per credit must be a number/);
	bad({ perCredit: "0" }, /Collateral per credit must be at least/);
	bad({ limit: "0", min: "5" }, /cannot be less than the smallest loan/);
	bad({ min: "0" }, /smallest loan must be greater than 0/);
	bad({ apr: "160001" }, /at most 160000/);
	bad({ days: "0" }, /at least 10 minutes/);
	bad({ validHours: "0" }, /stay valid for at least/);
	bad({ credit: "USDC", collateral: "USDC" }, /different tokens/);
	bad({ credit: "ETH" }, /USDC or HBAR/);
	// Amounts finer than the token would pass here and only fail at build time, after the wallet's approve ran.
	bad({ credit: "USDC", collateral: "HBAR", min: "0.0000001", limit: "1" }, /at most 6 decimals for USDC/);
	bad({ credit: "HBAR", collateral: "USDC", limit: "1.000000001" }, /at most 8 decimals for HBAR/);
	bad({ credit: "HBAR", collateral: "USDC", perCredit: "0.0650001" }, /at most 6 decimals for USDC/);
	bad({ apr: "4.005" }, /at most 2 decimals/);
	// Above 1e9 s PWN reads durationOrDate as a unix timestamp: 12,000 days would default in 2002.
	bad({ days: "12000" }, /at most 11574 days/);
});

test("accepts the finest amounts each token can hold", () => {
	assert.ok(lendLink({ ...terms, credit: "USDC", collateral: "HBAR", min: "0.000001", limit: "0.5", perCredit: "27.12345678" }, { appUrl: APP }).url);
	assert.ok(lendLink({ ...terms, apr: "4.25", days: "11574" }, { appUrl: APP }).url);
});

test("requires an absolute app URL, because a human has to open it", () => {
	assert.match(String(lendLink(terms).error), /appUrl is required/);
	assert.match(String(lendLink(terms, { appUrl: "/ui" }).error), /absolute/);
});

// The parity check with the page's validator is in borrower-app/src/lib/parity.test.ts: it imports lend.ts, which
// needs Vite's resolution.
