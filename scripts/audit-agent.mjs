// What an x402 seller on Hedera could fix, checked without paying it (lib/x402-audit.mjs).
//   node audit-agent.mjs <url> [--method GET|POST] [--body '{"q":1}'] [--no-docs] [--json]
//   node audit-agent.mjs https://api.paidcheck.dev/check --method POST
// Read-only: unpaid requests to the seller, GETs on its origin's docs, and mirror node reads of its payTo accounts.
import { auditSeller } from "./lib/x402-audit.mjs";

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const url = process.argv[2];
if (!url || url.startsWith("--")) { console.error("usage: node audit-agent.mjs <url> [--method GET|POST] [--body json] [--no-docs] [--json]"); process.exit(2); }
const body = arg("body") === undefined ? undefined : JSON.parse(arg("body"));
const r = await auditSeller({ url, method: arg("method")?.toUpperCase(), body, docs: !process.argv.includes("--no-docs") });
if (process.argv.includes("--json")) { console.log(JSON.stringify(r, null, 2)); process.exit(0); }

console.log(`${r.method} ${r.url} -> ${r.status ?? "no answer"}`);
for (const a of r.terms?.accepts ?? []) console.log(`  accepts ${a.network} ${a.asset} ${a.amount ?? a.maxAmountRequired} -> ${a.payTo}`);
for (const a of r.accounts) console.log(`  payTo ${a.account} (${a.net}): key ${a.key ?? "none"}, ${a.hbar.toFixed(2)} HBAR, memo ${JSON.stringify(a.memo)}`);
if (r.docs.length) console.log(`  docs: ${r.docs.join(", ")}`);
console.log(r.findings.length ? "\nFixes:" : "\nNothing to fix from the outside. Whether a retry is charged twice needs a paid test.");
r.findings.forEach((f, i) => console.log(`  ${i + 1}. [${f.severity}] ${f.fix}`));
