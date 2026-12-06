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
});

test("requires an absolute app URL, because a human has to open it", () => {
	assert.match(String(lendLink(terms).error), /appUrl is required/);
	assert.match(String(lendLink(terms, { appUrl: "/ui" }).error), /absolute/);
});

// The link builder and the page's form must accept and reject the same terms. They now share one validator
// (scripts/lib/lend-terms.mjs), and this is what would catch a future rule added to only one side.
test("the link builder and the page's validator agree on every case", async () => {
	const { termsProblem } = await import("../../borrower-app/src/lib/lend.ts");
	const matrix = [
		{ perCredit: "10", min: "1", limit: "1", apr: "15", days: "3", validHours: "24" }, // valid
		{ perCredit: "16", min: "0.5", limit: "16", apr: "10", days: "30", validHours: "1" }, // valid, other shape
		{ perCredit: "10", min: "1", limit: "1", apr: "160001", days: "3" }, // apr over max
		{ perCredit: "10", min: "0", limit: "1", apr: "10", days: "3" }, // min zero
		{ perCredit: "10", min: "5", limit: "1", apr: "10", days: "3" }, // limit below min
		{ perCredit: "0", min: "1", limit: "1", apr: "10", days: "3" }, // perCredit zero
		{ perCredit: "10", min: "1", limit: "1", apr: "10", days: "0" }, // term too short
		{ perCredit: "10", min: "1", limit: "1", apr: "10", days: "3", validHours: "0" }, // validity too short
		{ perCredit: "x", min: "1", limit: "1", apr: "10", days: "3" } // not a number
	];
	for (const t of matrix) {
		const days = Number(t.days);
		const pageVerdict = termsProblem({
			collateralPerCredit: t.perCredit,
			aprPercent: t.apr,
			minCredit: t.min,
			limit: t.limit,
			durationSec: days * 86_400,
			validSec: Number(t.validHours ?? 24) * 3600
		});
		const linkVerdict = lendLink(t, { appUrl: APP });
		// Both reject, or both accept. The messages may differ, the decision must not.
		assert.equal(
			pageVerdict !== null,
			'error' in linkVerdict,
			`disagree on ${JSON.stringify(t)}: page=${pageVerdict ?? 'ok'} link=${linkVerdict.error ?? 'ok'}`
		);
	}
});
