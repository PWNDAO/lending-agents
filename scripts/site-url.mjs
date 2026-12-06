// Keeps every tracked copy of the deployed gateway URL in step with deployments/site.json.
//
//   node site-url.mjs            # check: exit 1 and print each stale line when a file disagrees with site.json
//   node site-url.mjs --write    # rewrite every copy from deployments/site.json (run after changing `gateway`)
//
// To move to a new domain: edit `gateway` in deployments/site.json, run --write, commit both.
//
// Only origins recorded in site.json are rewritten. Other links may be added freely.
import fs from "fs";

const SITE_FILE = new URL("../deployments/site.json", import.meta.url);
const site = JSON.parse(fs.readFileSync(SITE_FILE, "utf8"));
const current = new URL(site.gateway).origin;
if (!current.startsWith("https://") || site.gateway !== current) {
	throw new Error("deployments/site.json gateway must be an HTTPS origin without a trailing slash");
}

const previous = new Set([site.applied, ...(site.aliases ?? [])]
	.filter(Boolean).map((url) => new URL(url).origin).filter((origin) => origin !== current));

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

const PUBLISHED = "scripts/data/agent-map.json";
const root = new URL("../", import.meta.url);
const URL_RE = /(https?:\/\/(?:\[[\da-f:.]+\](?::\d+)?|[^/\s?#()\[\]"'<>`]+))[^\s()\[\]"'<>`]*/gi;
const read = (f) => fs.readFileSync(new URL(f, root), "utf8");

// A bare URL in prose can end in punctuation. Leave that punctuation with the path, query and fragment.
const originText = (prefix) => prefix.replace(/[.,;!]+$/, "");
const originOf = (prefix) => {
	try { return new URL(originText(prefix)).origin; } catch { return null; }
};
const staleUrls = (text) => Array.from(text.matchAll(URL_RE))
	.filter(([, prefix]) => previous.has(originOf(prefix))).map(([url]) => url);

const swap = (text) => text.replace(URL_RE, (url, prefix) => previous.has(originOf(prefix))
	? current + url.slice(originText(prefix).length)
	: url);

if (process.argv.includes("--write")) {
	for (const f of FILES) {
		const before = read(f);
		const after = swap(before);
		if (after !== before) fs.writeFileSync(new URL(f, root), after);
	}
	site.applied = current;
	site.aliases = [...previous];
	fs.writeFileSync(SITE_FILE, `${JSON.stringify(site, null, 2)}\n`);
	console.log(`wrote ${current} into ${FILES.length} files; previous: ${[...previous].join(", ") || "none"}`);
	process.exit(0);
}

const stale = [];
for (const f of FILES) {
	for (const [i, line] of read(f).split("\n").entries()) {
		const bad = staleUrls(line);
		if (bad.length) stale.push({ f, line: i + 1, bad, text: line.trim() });
	}
}
const missing = MUST_MENTION.filter((f) => !Array.from(read(f).matchAll(URL_RE))
	.some(([, prefix]) => originOf(prefix) === current));

// The gateway that serves the app also has to answer, so a docs edit to a dead host does not go unnoticed.
const reachable = await fetch(`${current}/health`, { signal: AbortSignal.timeout(8000) })
	.then((r) => r.ok).catch(() => false);

for (const s of stale) console.error(`${s.f}:${s.line}  ${s.bad.join(", ")}\n    ${s.text}`);
// The map contains published HOL profiles. Report each stale profile so updating one network cannot hide the other.
for (const { id, bio, endpoint } of JSON.parse(read(PUBLISHED)).agents) {
	const urls = staleUrls(`${bio ?? ""} ${endpoint ?? ""}`);
	if (urls.length) console.warn(`${PUBLISHED} (${id})  still carries an old gateway URL: ${urls.join(", ")}. Republish the HOL profile on that network and rebuild the map.`);
}
if (missing.length) for (const f of missing) console.error(`${f}  does not mention ${current}`);
if (!reachable) console.error(`${current}/health did not answer 200`);
if (stale.length || missing.length || !reachable) {
	console.error(`\nrun: node site-url.mjs --write   (deployments/site.json gateway = ${current})`);
	process.exit(1);
}
console.log(`${FILES.length} files agree on ${current} (${site.host}), which answers`);
