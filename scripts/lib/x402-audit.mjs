// What an x402 seller on Hedera could fix, found without paying it: one unpaid request (and the other HTTP method if
// that one answers 405), the decoded 402, the agent docs on its origin, and its payTo accounts on the mirror node.
// Read-only: no payment is signed, nothing is sent to the seller but plain unpaid requests.
//   auditSeller({ url, method?, body? }) -> { url, method, status, terms, docs, accounts, findings: [{ id, severity, fix }] }
// Findings are ordered high, medium, low. What only a paid retry can show (a double charge) is out of scope.

const MIRROR = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet.mirrornode.hedera.com" };
const UA = "x402-audit/1.0 (read-only, never pays)";
const RANK = { high: 0, medium: 1, low: 2 };
const DOCS = ["/llms.txt", "/openapi.json", "/.well-known/agent.json", "/.well-known/agent-card.json"];

// "hedera:testnet" (v2) or "hedera-testnet" (v1) -> "testnet"; anything else -> null.
export const hederaNet = (n) => /^hedera[:-](testnet|mainnet)$/.exec(String(n ?? ""))?.[1] ?? null;

async function call(fetchImpl, url, { method = "GET", body, timeoutMs }) {
  const t0 = Date.now();
  try {
    const r = await fetchImpl(url, {
      method, redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json", "user-agent": UA, ...(body !== undefined && { "content-type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await r.text().catch(() => "");
    return { status: r.status, headers: r.headers, text: text.slice(0, 20_000), ms: Date.now() - t0 };
  } catch (e) {
    const error = e.name === "TimeoutError" ? "timeout" : String(e.cause?.code ?? e.cause?.message ?? e.message).slice(0, 80);
    return { status: null, error, ms: Date.now() - t0 };
  }
}

// The payment terms of a 402: the v2 PAYMENT-REQUIRED header, else a v1 JSON body with accepts.
export function decodeTerms(res) {
  const h = res.headers?.get?.("payment-required");
  if (h) { try { return { ...JSON.parse(Buffer.from(h, "base64").toString("utf8")), via: "header" }; } catch { return { invalid: "PAYMENT-REQUIRED header is not base64 JSON" }; } }
  try { const j = JSON.parse(res.text); if (Array.isArray(j?.accepts)) return { ...j, via: "body" }; } catch {}
  return null;
}

// What the 402 itself says, and what it should say.
export function termsFindings(t) {
  const out = [], add = (id, severity, fix) => out.push({ id, severity, fix });
  if (t.invalid) return [{ id: "terms-unreadable", severity: "high", fix: `${t.invalid}; buyers cannot read the price.` }];
  const accepts = t.accepts ?? [];
  if (!accepts.length) return [{ id: "no-accepts", severity: "high", fix: "The 402 lists no payment option (accepts is empty), so no buyer can pay." }];
  if (t.x402Version !== 2 || t.via !== "header") add("x402-v1", "medium", "Move to x402 v2: terms in the PAYMENT-REQUIRED header. Current v2 clients and marketplaces read only that.");
  const hedera = accepts.filter(a => hederaNet(a.network));
  if (!hedera.length) add("not-hedera", "low", "No payment option is on Hedera.");
  for (const a of hedera) {
    if (!/^0\.0\.\d+$/.test(String(a.payTo ?? ""))) add("payto-format", "high", `payTo "${a.payTo}" is not a Hedera account id (0.0.x).`);
    const amount = String(a.amount ?? a.maxAmountRequired ?? "");
    if (!/^\d+$/.test(amount) || BigInt(amount) === 0n) add("amount", "high", `The ${a.network} option has no positive amount.`);
  }
  const assets = new Set(hedera.map(a => a.asset));
  if (hedera.length && !assets.has("0.0.0")) add("no-hbar-option", "low", "Offer HBAR (asset 0.0.0) next to USDC: buyers that hold no USDC, or never associated it, can still pay.");
  if (hedera.length && assets.size === 1 && assets.has("0.0.0")) add("no-usdc-option", "low", "Offer USDC next to HBAR: most agent budgets are in USDC, and the price then does not move with the HBAR rate.");
  const desc = String(t.resource?.description ?? accepts[0]?.description ?? "").trim();
  if (desc.length < 30) add("description", "medium", "Say in the 402's resource.description what one call returns (and for whom). Agents choose from that line; now it is empty or a few words.");
  const ext = t.extensions ?? {};
  if (!ext["payment-identifier"]) add("payment-identifier", "medium", "Declare the payment-identifier extension in the 402 and replay the first answer for a repeated id. Buyers cannot see that a retry is safe, and tests such as Shopper flag it.");
  if (!ext.bazaar) add("bazaar", "medium", "Add bazaar discovery metadata (input schema and an example input) to the 402. Marketplaces such as h402 list from it and test-buy with the example.");
  else if (!JSON.stringify(ext.bazaar).match(/"(example|input)"/)) add("bazaar-example", "low", "Your bazaar metadata has no example input; marketplaces test-buy with that example before they list you.");
  return out;
}

// payTo on the mirror node: exists, has a key, can receive the asset, and says who it is.
async function accountFindings(fetchImpl, terms, { mirror, timeoutMs }) {
  const out = [], accounts = [], seen = new Set();
  for (const a of terms.accepts ?? []) {
    const net = hederaNet(a.network), id = String(a.payTo ?? "");
    if (!net || !/^0\.0\.\d+$/.test(id)) continue;
    const base = mirror(net), assets = (terms.accepts ?? []).filter(x => x.payTo === a.payTo && hederaNet(x.network) === net).map(x => x.asset);
    if (seen.has(net + id)) continue;
    seen.add(net + id);
    const r = await call(fetchImpl, `${base}/api/v1/accounts/${id}?transactions=false`, { timeoutMs });
    if (r.status === 404) { out.push({ id: "payto-missing", severity: "high", fix: `payTo ${id} does not exist on Hedera ${net}; every payment to it fails.` }); continue; }
    if (r.status !== 200) continue; // mirror trouble is not the seller's
    const acct = JSON.parse(r.text);
    const info = { net, account: id, key: acct.key?._type ?? null, hbar: (acct.balance?.balance ?? 0) / 1e8, memo: acct.memo ?? "", autoAssoc: acct.max_automatic_token_associations };
    accounts.push(info);
    if (!acct.key) out.push({ id: "hollow-payto", severity: "high", fix: `payTo ${id} on ${net} is a hollow account (no key yet): it cannot sign anything until it completes. Send one transaction from it.` });
    for (const token of new Set(assets.filter(x => x && x !== "0.0.0"))) {
      const t = await call(fetchImpl, `${base}/api/v1/accounts/${id}/tokens?token.id=${token}`, { timeoutMs });
      if (t.status !== 200) continue;
      if (!JSON.parse(t.text).tokens?.length && info.autoAssoc === 0)
        out.push({ id: "not-associated", severity: "high", fix: `payTo ${id} on ${net} is not associated with ${token} and has no automatic association slots, so ${token} payments to it fail. Associate the token.` });
    }
    if (!/hcs-11|uaid|hcs:\/\//i.test(info.memo)) out.push({ id: "no-identity", severity: "low", fix: `payTo ${id} on ${net} publishes no agent identity (no HCS-11 profile in the account memo). Buyers cannot link the account they pay to your agent.` });
    if (net === "mainnet" && info.hbar < 2) out.push({ id: "low-hbar", severity: "low", fix: `payTo ${id} holds ${info.hbar.toFixed(2)} HBAR on mainnet: too little to pay for its own inputs or HCS messages.` });
  }
  return { findings: out, accounts };
}

async function docsOn(fetchImpl, origin, timeoutMs) {
  const found = [];
  await Promise.all(DOCS.map(async (p) => {
    const r = await call(fetchImpl, origin + p, { timeoutMs });
    if (r.status === 200 && r.text.trim() && !/^\s*<(!doctype|html)/i.test(r.text)) found.push(p);
  }));
  return found.sort();
}

export async function auditSeller({ url, method: listed, body, fetchImpl = fetch, mirror = (net) => MIRROR[net], docs = true, timeoutMs = 8000 } = {}) {
  const out = { url, method: listed ?? (body === undefined ? "GET" : "POST"), status: null, terms: null, docs: [], accounts: [], findings: [] };
  const add = (id, severity, fix) => out.findings.push({ id, severity, fix });
  let origin;
  try { origin = new URL(url).origin; } catch { add("bad-url", "high", `"${url}" is not a URL.`); return out; }

  let res = await call(fetchImpl, url, { method: out.method, body, timeoutMs });
  // No answer at all is often a cold start (Fly, Render and Railway suspend idle machines): ask once more, with time
  // to wake, before calling the endpoint unreachable.
  if (res.status === null) res = await call(fetchImpl, url, { method: out.method, body, timeoutMs: timeoutMs * 2 });
  // Express and most frameworks answer 404 for a POST-only route hit with GET: without a listed method, try POST too.
  if (res.status === 404 && !listed && out.method === "GET") {
    const alt = await call(fetchImpl, url, { method: "POST", body: {}, timeoutMs });
    if (alt.status !== null && ![404, 405].includes(alt.status)) { out.method = "POST"; res = alt; }
  }
  // 405: try the other method before judging. If the method came from the seller's own listing, a 402 on the other
  // one means the listing is wrong.
  if (res.status === 405) {
    const other = out.method === "GET" ? "POST" : "GET";
    const alt = await call(fetchImpl, url, { method: other, body: other === "POST" ? (body ?? {}) : undefined, timeoutMs });
    if (alt.status === 405) add("no-method", "medium", "Both GET and POST answer 405; say which method the endpoint takes.");
    else if (alt.status !== null && alt.status !== 404) {
      if (listed && alt.status === 402) add("wrong-method", "medium", `${listed} answers 405 but ${other} asks for payment: say ${other} wherever the endpoint is listed.`);
      out.method = other; res = alt;
    }
  }
  out.status = res.status;
  if (res.status === null) { add("unreachable", "high", `The endpoint does not answer (${res.error}).`); return out; }
  if (res.status === 404 || res.status === 410) { add("gone", "high", `The endpoint answers HTTP ${res.status}: fix it or update where it is listed.`); return out; }
  if (res.status >= 500) { add("server-error", "high", `The endpoint answers HTTP ${res.status} to an unpaid request.`); return out; }
  if (res.status >= 300 && res.status < 400) {
    const to = res.headers?.get?.("location") ?? "";
    add("redirect", "medium", url.startsWith("http://") && to.startsWith("https://")
      ? `The listed URL is http:// and redirects to https (HTTP ${res.status}); x402 clients do not follow redirects on paid calls. List the https URL.`
      : `The endpoint redirects (HTTP ${res.status}); x402 clients and verifiers often do not follow redirects. Publish the final URL.`);
  }
  if (res.status === 400 || res.status === 422) {
    add("validates-before-402", "medium", body === undefined || (body && !Object.keys(body).length)
      ? `An unpaid request without a body gets HTTP ${res.status} instead of 402. Answer 402 first (validate only the paid retry), so buyers and marketplace verifiers can read the price.`
      : `The example body gets HTTP ${res.status} before payment; check the input it expects.`);
    // Learn the terms anyway, if a GET or an empty POST reveals them.
  }
  if (res.status === 200) { add("free", "low", "The endpoint answers 200 without payment; if it is meant to be paid, put the x402 middleware in front of it."); }

  out.terms = res.status === 402 ? decodeTerms(res) : null;
  if (res.status === 402 && !out.terms) add("402-without-terms", "high", "The endpoint answers 402 but states no terms (no PAYMENT-REQUIRED header, no accepts in the body), so nobody can pay it.");
  if (out.terms) {
    out.findings.push(...termsFindings(out.terms));
    const acc = await accountFindings(fetchImpl, out.terms, { mirror, timeoutMs });
    out.accounts = acc.accounts;
    out.findings.push(...acc.findings);
  }
  if (docs) {
    out.docs = await docsOn(fetchImpl, origin, timeoutMs);
    if (!out.docs.length) add("no-docs", "low", `Publish /llms.txt or /openapi.json on ${origin}: agents read them to build a valid paid call instead of guessing the body.`);
  }
  // One finding per kind (testnet and mainnet payTo often share the same gap): keep the most severe.
  out.findings.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const kinds = new Set();
  out.findings = out.findings.filter(f => !kinds.has(f.id) && kinds.add(f.id));
  return out;
}
