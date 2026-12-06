import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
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

const requiredFiles = ["README.md", ".env.example", "docs/user-stories.md", "scripts/matchmaker-page/pay.mjs"];
const skillFiles = ["skills/pwn-hedera/SKILL.md", "skills/pwn-hedera-local-ui/SKILL.md"];

test("every file that quotes the host is in the sync script's list", () => {
	// The list is what --write rewrites and what --check reports on. A file that quotes the host but is missing
	// from it goes stale silently — the skills did exactly that.
	const script = read("scripts/site-url.mjs");
	const listed = new Set(
		(/const FILES = \[([^\]]+)\]/.exec(script)[1].match(/"[^"]+"/g) ?? []).map((s) => s.slice(1, -1))
	);
	const site = JSON.parse(read("deployments/site.json"));
	const quotesHost = [...requiredFiles, ...skillFiles].filter((f) => read(f).includes(site.gateway));
	for (const f of quotesHost) assert.ok(listed.has(f), `${f} quotes the gateway but is not in FILES`);
	// And the reverse: a listed file must exist, so a rename cannot leave a dead entry.
	for (const f of listed) assert.doesNotThrow(() => fs.accessSync(new URL(f, root)), `${f} is listed but missing`);
});

const gateway = "https://gateway.example";
const applied = "https://old.example";
const alias = "https://older.example";

function siteFixture(t) {
	const dir = fs.mkdtempSync(join(tmpdir(), "gateway-url-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const write = (file, contents) => {
		const path = join(dir, file);
		fs.mkdirSync(dirname(path), { recursive: true });
		fs.writeFileSync(path, contents);
	};
	write("scripts/site-url.mjs", read("scripts/site-url.mjs"));
	write("deployments/site.json", JSON.stringify({ gateway, applied, aliases: [alias] }));
	write("scripts/data/agent-map.json", JSON.stringify({ agents: [] }));
	for (const file of requiredFiles) write(file, gateway);
	for (const file of skillFiles) write(file, "See <gateway>");
	const mockHealth = "data:text/javascript," + encodeURIComponent("globalThis.fetch = async () => ({ ok: true });");
	return {
		write,
		read: (file) => fs.readFileSync(join(dir, file), "utf8"),
		run: (...args) => {
			const result = spawnSync(process.execPath, ["--import", mockHealth, "scripts/site-url.mjs", ...args], {
				cwd: dir, encoding: "utf8"
			});
			assert.ifError(result.error);
			return result;
		}
	};
}

test("write replaces prior gateway origins and preserves URL suffixes and third-party links", (t) => {
	const site = siteFixture(t);
	const unchanged = "https://docs.example/reference https://old.example.net/matchmaker";
	site.write("README.md", `[${applied}](${applied}/matchmaker?test=1#result) ${alias}?health=1. ${applied}. ${unchanged}`);
	const check = site.run();
	assert.equal(check.status, 1);
	assert.match(check.stderr, /README\.md:1.*old\.example/);

	const write = site.run("--write");
	assert.equal(write.status, 0, write.stderr);
	assert.equal(site.read("README.md"), `[${gateway}](${gateway}/matchmaker?test=1#result) ${gateway}?health=1. ${gateway}. ${unchanged}`);
	const saved = site.read("deployments/site.json");
	assert.deepEqual(JSON.parse(saved), { gateway, applied: gateway, aliases: [applied, alias] });
	assert.equal(site.run("--write").status, 0);
	assert.equal(site.read("deployments/site.json"), saved);
	assert.equal(site.run().status, 0);
});

test("check requires the exact gateway origin in required files", (t) => {
	const site = siteFixture(t);
	site.write("README.md", `https://gateway.example.net/matchmaker https://docs.example/link/${gateway}`);
	const check = site.run();
	assert.equal(check.status, 1);
	assert.match(check.stderr, /README\.md  does not mention https:\/\/gateway\.example/);
});

test("check reports stale published profiles individually", (t) => {
	const site = siteFixture(t);
	site.write("scripts/data/agent-map.json", JSON.stringify({
		agents: [
			{ id: "testnet:0.0.1", bio: `Gateway: ${gateway}/matchmaker` },
			{ id: "mainnet:0.0.2", bio: `Gateway: ${alias}/matchmaker` }
		]
	}));
	const check = site.run();
	assert.equal(check.status, 0);
	assert.match(check.stderr, /mainnet:0\.0\.2/);
	assert.doesNotMatch(check.stderr, /testnet:0\.0\.1/);
});
