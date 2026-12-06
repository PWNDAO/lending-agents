import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RelayLimitError, relayGuard } from "../lib/offer-relay.mjs";

// POST /v1/offers is free and pays the HCS fee, so the same offer must be published once, and one client cannot
// relay without limit.

test("publishes a proposal hash once; a repeat gets the first seq back", async () => {
	let published = 0;
	const g = relayGuard({ findPublished: async () => null });
	const publish = async () => 100 + ++published;
	assert.deepEqual(await g.once("0xAB", publish), { seq: 101, duplicate: false });
	assert.deepEqual(await g.once("0xab", publish), { seq: 101, duplicate: true });
	assert.equal(published, 1);
});

test("concurrent posts of the same offer share one publish", async () => {
	let published = 0;
	const g = relayGuard({ findPublished: async () => null });
	const publish = () => new Promise((r) => setTimeout(() => r(50 + ++published), 10));
	const [a, b] = await Promise.all([g.once("0x1", publish), g.once("0x1", publish)]);
	assert.equal(published, 1);
	assert.equal(a.seq, 51);
	assert.equal(b.seq, 51);
});

test("an offer already on the topic is not published again", async () => {
	let published = 0;
	const g = relayGuard({ findPublished: async (h) => (h === "0xfeed" ? 39 : null) });
	assert.deepEqual(await g.once("0xFEED", async () => ++published), { seq: 39, duplicate: true });
	assert.equal(published, 0);
});

test("a failed publish can be retried", async () => {
	const g = relayGuard({ findPublished: async () => null });
	await assert.rejects(g.once("0x2", async () => { throw new Error("hcs down"); }), /hcs down/);
	assert.deepEqual(await g.once("0x2", async () => 7), { seq: 7, duplicate: false });
});

test("caps relays per client per window", () => {
	let t = 0;
	const g = relayGuard({ findPublished: async () => null, limit: 2, windowMs: 1000, now: () => t });
	assert.equal(g.allow("1.2.3.4"), true);
	assert.equal(g.allow("1.2.3.4"), true);
	assert.equal(g.allow("1.2.3.4"), false);
	assert.equal(g.allow("5.6.7.8"), true, "another client has its own budget");
	t = 1001;
	assert.equal(g.allow("1.2.3.4"), true, "the window slides");
});

test("keeps a shared publish budget across clients and restarts, including failed writes", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "offer-relay-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	let now = 100;
	const options = {
		findPublished: async (hash) => hash === "known" ? 11 : null,
		publishLimit: 2,
		stateFile: path.join(dir, "attempts.json"),
		windowMs: 1000,
		now: () => now
	};
	let sent = 0;
	const publish = async () => ++sent;
	const first = relayGuard(options);
	assert.equal(first.allow("first-address"), true);
	await assert.rejects(first.once("unsure", async () => { throw new Error("receipt unavailable"); }), /receipt unavailable/);
	await first.once("first", publish);

	const restarted = relayGuard(options);
	assert.equal(restarted.allow("second-address"), true);
	await assert.rejects(restarted.once("second", publish), RelayLimitError);
	assert.deepEqual(await restarted.once("known", publish), { seq: 11, duplicate: true });
	assert.equal(sent, 1);

	now += 1000;
	assert.deepEqual(await restarted.once("second", publish), { seq: 2, duplicate: false });
});
