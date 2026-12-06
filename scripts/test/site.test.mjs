import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { GATEWAY } from "../lib/site.mjs";

// A domain change is one edit to deployments/site.json plus `node site-url.mjs --write`. These pin the invariant
// that nothing hardcodes a gateway URL of its own again, which is what made the old host live in five places.
const root = new URL("../../", import.meta.url);
const read = (f) => fs.readFileSync(new URL(f, root), "utf8");

test("site.json holds the gateway every consumer reads", () => {
	const site = JSON.parse(read("deployments/site.json"));
	assert.match(site.gateway, /^https:\/\/[^/]+$/, "gateway must be an origin with no trailing slash or path");
	assert.equal(GATEWAY, site.gateway);
	assert.equal(site.applied, site.gateway, "applied must track gateway, or --write loses the previous URL");
});

test("code that calls the gateway imports the artifact, not a literal", () => {
	// A hostname pattern would miss a hardcoded custom domain. What matters is provenance: such a file must
	// import lib/site.mjs (scripts) or deployments/site.json (the app). Comment lines are exempt.
	const consumers = {
		"scripts/matchmaker-agent.mjs": /lib\/site\.mjs/,
		"scripts/register-matchmaker.mjs": /lib\/site\.mjs/,
		"scripts/x402-setup.mjs": /lib\/site\.mjs/,
		"borrower-app/src/lib/config.ts": /deployments\/site\.json/,
		"scripts/lib/site.mjs": /deployments\/site\.json/
	};
	for (const [f, importRe] of Object.entries(consumers)) {
		assert.match(read(f), importRe, `${f} must read the gateway from deployments/site.json`);
	}

	// A gateway URL assigned as a literal is the stale copy, whatever the domain. Other URLs in these files
	// (REPO, HashScan) belong to someone else and are fine.
	for (const f of Object.keys(consumers).filter((x) => x !== "scripts/lib/site.mjs")) {
		const literals = read(f).split("\n")
			.filter((l) => /GATEWAY\w*\s*=\s*["'`]https?:/.test(l));
		assert.deepEqual(literals, [], `${f} assigns a gateway URL literal; read it from deployments/site.json instead`);
	}
});

test("the app and the scripts resolve the same gateway", () => {
	const config = read("borrower-app/src/lib/config.ts");
	assert.match(config, /from ['"]\.\.\/\.\.\/\.\.\/deployments\/site\.json['"]/, "config.ts must import the artifact");
	assert.match(config, /site\.gateway/, "config.ts must read site.gateway, not a literal");
});
