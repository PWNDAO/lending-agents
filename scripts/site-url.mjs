// Keeps every tracked copy of the deployed gateway URL in step with deployments/site.json.
//
//   node site-url.mjs            # check: exit 1 and print each stale line when a file disagrees with site.json
//   node site-url.mjs --write    # rewrite every copy from deployments/site.json (run after changing `gateway`)
//
// To move to a new domain: edit `gateway` in deployments/site.json, run --write, commit both.
//
// A file's URLs are split by host: a host in THIRD_PARTY is a link to someone else and is never touched; every other
// host is treated as this gateway and is rewritten. That is a denylist on purpose: a new nicer domain cannot be
// anticipated by a pattern like "*.up.railway.app", and the failure mode of guessing wrong is silent.
import fs from "fs";

const SITE_FILE = new URL("../deployments/site.json", import.meta.url);
const site = JSON.parse(fs.readFileSync(SITE_FILE, "utf8"));
const trim = (u) => u.replace(/\/+$/, "");

const current = trim(site.gateway);
const known = [...new Set([site.applied, ...(site.aliases ?? [])].filter(Boolean).map(trim))];
const previous = known.filter((u) => u !== current);

// Hosts that belong to someone else. Anything else in these files is the deployed gateway.
const THIRD_PARTY = new Set([
	"github.com", "raw.githubusercontent.com", "hashscan.io", "testnet.hashio.io", "mainnet.hashio.io",
	"testnet.mirrornode.hedera.com", "mainnet.mirrornode.hedera.com", "api.coingecko.com", "api.blocky402.com",
	"docs.hedera.com", "docs.pwn.xyz", "x402.org", "portal.hedera.com", "hol.org", "svelte.dev",
	"localhost", "127.0.0.1"
]);
const hostOf = (url) => {
	try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ""); } catch { return null; }
};
const isGateway = (url) => {
	const h = hostOf(url);
	return !!h && !THIRD_PARTY.has(h) && h !== "localhost" && !h.endsWith(".invalid");
};

// Files that carry the full URL as text. Code imports scripts/lib/site.mjs; the skills name the artifact and also
// state the host ("Today it is …"), which goes stale silently without this list.
// matchmaker-page/pay.mjs is served to users as a standalone snippet, so it cannot import the artifact and keeps the
// literal — which is exactly why it is checked here.
const FILES = [
	"README.md", ".env.example", "docs/user-stories.md", "scripts/matchmaker-page/pay.mjs",
	"skills/pwn-hedera/SKILL.md", "skills/pwn-hedera-local-ui/SKILL.md"
];
// Of those, the ones that state the host outright, so they must mention the current one. A skill that only names
// `<gateway>` is checked for a stale URL but need not repeat the host.
const MUST_MENTION = ["README.md", ".env.example", "docs/user-stories.md", "scripts/matchmaker-page/pay.mjs"];

// Republished from register-matchmaker.mjs, so a swap needs a re-registration, not an edit. Not fatal here: it is
// outside state, and the map is rebuilt from the chain.
const PUBLISHED = ["scripts/data/agent-map.json"];

const root = new URL("../", import.meta.url);
const URL_RE = /https?:\/\/[^\s)"'`<>]+/g;
const read = (f) => fs.readFileSync(new URL(f, root), "utf8");

// Swap the origin only, so a path survives: https://old/matchmaker -> https://new/matchmaker.
const originOf = (url) => /^https?:\/\/[^/]+/.exec(url)?.[0] ?? null;
const swap = (text) => (text.match(URL_RE) ?? [])
	.filter(isGateway)
	.reduce((acc, url) => {
		const origin = trim(originOf(url));
		return origin === current ? acc : acc.split(origin).join(current);
	}, text);

if (process.argv.includes("--write")) {
	for (const f of FILES) fs.writeFileSync(new URL(f, root), swap(read(f)));
	site.applied = current;
	site.aliases = [...new Set([...previous, ...known])];
	fs.writeFileSync(SITE_FILE, `${JSON.stringify(site, null, 2)}\n`);
	console.log(`wrote ${current} into ${FILES.length} files; previous: ${previous.join(", ") || "none"}`);
	process.exit(0);
}

const stale = [];
for (const f of FILES) {
	for (const [i, line] of read(f).split("\n").entries()) {
		const bad = (line.match(URL_RE) ?? []).filter((u) => isGateway(u) && !trim(u).startsWith(current));
		if (bad.length) stale.push({ f, line: i + 1, bad, text: line.trim() });
	}
}
const missing = MUST_MENTION.filter((f) => !read(f).includes(current));

// The gateway that serves the app also has to answer, so a docs edit to a dead host does not go unnoticed.
const reachable = await fetch(`${current}/health`, { signal: AbortSignal.timeout(8000) })
	.then((r) => r.ok).catch(() => false);

for (const s of stale) console.error(`${s.f}:${s.line}  ${s.bad.join(", ")}\n    ${s.text}`);
const published = PUBLISHED.filter((f) => (read(f).match(URL_RE) ?? []).some(isGateway) && !read(f).includes(current));
for (const f of published) console.warn(`${f}  still carries an old host in published text: run node scripts/register-matchmaker.mjs, then rebuild the map`);
if (missing.length) for (const f of missing) console.error(`${f}  does not mention ${current}`);
if (!reachable) console.error(`${current}/health did not answer 200`);
if (stale.length || missing.length || !reachable) {
	console.error(`\nrun: node site-url.mjs --write   (deployments/site.json gateway = ${current})`);
	process.exit(1);
}
console.log(`${FILES.length} files agree on ${current} (${site.host}), which answers`);
