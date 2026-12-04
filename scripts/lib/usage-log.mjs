// Durable usage log for the x402 gateway, and the data behind the public /usage page.
// One JSON line per call in USAGE_LOG_FILE (default: <RAILWAY_VOLUME_MOUNT_PATH>/usage.jsonl on Railway, else
// scripts/.cache/usage.jsonl). A row holds route, model, tokens, what we charged, what OpenRouter cost us, payer and
// the Hedera transaction; never prompts or completions. usage-page/backfill.jsonl adds calls from before the log. If the file cannot be written the gateway keeps running and
// the page falls back to on-chain payments, which the mirror node always has.
//
// Joining a call to its payment: the paid handler runs before the payment is settled, so the handler parks its
// details under the request's PAYMENT-SIGNATURE and onAfterSettle picks them up by the same signature.
import fs from "fs";
import path from "path";
import crypto from "crypto";

const MIRROR = process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const USDC = "0.0.429274";
const FILE = process.env.USAGE_LOG_FILE
  ?? (process.env.RAILWAY_VOLUME_MOUNT_PATH ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, "usage.jsonl")
    : new URL("../.cache/usage.jsonl", import.meta.url).pathname);

const rows = [];
let writable = false;
try {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  if (fs.existsSync(FILE)) for (const line of fs.readFileSync(FILE, "utf8").split("\n")) {
    if (line.trim()) try { rows.push(JSON.parse(line)); } catch {}
  }
  fs.appendFileSync(FILE, "");
  writable = true;
} catch (e) {
  console.error(`usage log: ${FILE} not writable (${e.message}); usage is kept in memory only`);
}

function append(row) {
  rows.push(row);
  if (rows.length > 50_000) rows.splice(0, rows.length - 50_000);
  if (writable) try { fs.appendFileSync(FILE, JSON.stringify(row) + "\n"); } catch (e) { console.error("usage log:", e.message); }
}

// Calls from before the log existed, recovered from Railway deploy logs: shown, never written to the log.
const BACKFILL = (() => {
  try {
    return fs.readFileSync(new URL("../usage-page/backfill.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
})();

// "0.0.9185802@1796402411.344849090" and "0.0.9185802-1796402411-344849090" are the same transaction.
export const txKey = (tx) => String(tx ?? "").replace("@", "-").replace(/\.(\d+)$/, "-$1");

// --- Call details parked until the payment settles (or dropped after 10 minutes).
const parked = new Map();
// Key: hash of the signed payload inside PAYMENT-SIGNATURE (base64 JSON), the same object onAfterSettle receives.
const payloadKey = (p) => p?.payload ? crypto.createHash("sha256").update(JSON.stringify(p.payload)).digest("hex") : null;
const headerKey = (h) => { try { return payloadKey(JSON.parse(Buffer.from(h, "base64").toString("utf8"))); } catch { return null; } };

export function parkCall(req, details) {
  const k = headerKey(req.get("payment-signature"));
  if (!k) return;
  parked.set(k, { ...details, parkedAt: Date.now() });
  for (const [key, v] of parked) if (Date.now() - v.parkedAt > 600_000) parked.delete(key);
}

// A call that failed before settlement: not charged, but worth seeing (model errors, upstream outages).
export function logFailure(details) {
  append({ at: new Date().toISOString(), status: "failed", ...details });
}

// Called from onAfterSettle with the row the gateway already builds, and the signed payload.
export function logSettled(row, paymentPayload) {
  const k = payloadKey(paymentPayload);
  const d = k && parked.get(k);
  if (d) parked.delete(k);
  // A plain quote (no explain) uses no LLM, so it costs us nothing.
  const { parkedAt, ...details } = d ?? (row.route === "/v1/quote" ? { costUsd: 0 } : {});
  append({ ...row, status: "paid", ...details, chargedUsd: row.usd });
}

// --- Payments to PAY_TO on the mirror node: transfers whose network fee the x402 facilitator paid.
let feePayerCache = null;
async function facilitatorFeePayer(facilitator, network) {
  if (feePayerCache) return feePayerCache;
  const r = await fetch(facilitator.replace(/\/$/, "") + "/supported", { signal: AbortSignal.timeout(10_000) });
  const kind = (await r.json()).kinds?.find(k => k.network === network && k.extra?.feePayer);
  if (!kind) throw new Error(`facilitator has no fee payer for ${network}`);
  return (feePayerCache = kind.extra.feePayer);
}

let chainCache = null;
async function chainPayments(payTo, feePayerId) {
  if (chainCache && Date.now() - chainCache.at < 30_000) return chainCache.list;
  const out = [];
  let next = `/api/v1/transactions?account.id=${payTo}&transactiontype=CRYPTOTRANSFER&order=desc&limit=100`;
  for (let i = 0; i < 20 && next; i++) {
    const r = await fetch(MIRROR + next, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`mirror ${r.status}`);
    const j = await r.json();
    for (const t of j.transactions ?? []) {
      if (t.result !== "SUCCESS") continue;
      const feePayer = t.transaction_id.split("-")[0];
      const usdc = (t.token_transfers ?? []).filter(x => x.token_id === USDC);
      const inUsdc = usdc.find(x => x.account === payTo && x.amount > 0);
      const inHbar = !inUsdc && (t.transfers ?? []).find(x => x.account === payTo && x.amount > 0);
      const from = inUsdc ? usdc.find(x => x.amount < 0)?.account
        : inHbar ? (t.transfers ?? []).find(x => x.amount < 0 && x.account !== feePayer)?.account : null;
      if (!from || feePayer !== feePayerId) continue;
      out.push({ at: new Date(Number(t.consensus_timestamp) * 1000).toISOString(), payer: from, feePayer,
        asset: inUsdc ? "USDC" : "HBAR", amount: inUsdc ? inUsdc.amount / 1e6 : inHbar.amount / 1e8,
        tx: t.transaction_id, link: `https://hashscan.io/testnet/transaction/${t.consensus_timestamp}` });
    }
    next = j.links?.next;
  }
  chainCache = { at: Date.now(), list: out };
  return out;
}

// --- Everything the page shows. Calls from the log, joined with on-chain payments by transaction id; payments the
// log does not know (before it existed, or lost) appear with model unknown.
export async function usageView({ payTo, facilitator, network, budget, names = {} }) {
  let chain = [], chainError = null;
  try { chain = await chainPayments(payTo, await facilitatorFeePayer(facilitator, network)); } catch (e) { chainError = e.message; }
  const byTx = new Map(chain.map(p => [txKey(p.tx), p]));
  const seen = new Set();
  const logged = new Set(rows.map(r => txKey(r.tx)));
  const calls = [...rows, ...BACKFILL.filter(r => !logged.has(txKey(r.tx)))].map(r => {
    const p = r.tx ? byTx.get(txKey(r.tx)) : null;
    if (p) seen.add(txKey(p.tx));
    return { ...r, onChain: !!p, link: p?.link ?? null };
  });
  for (const p of chain) if (!seen.has(txKey(p.tx))) calls.push({
    at: p.at, status: "paid", route: null, payer: p.payer,
    asset: p.asset, amount: p.amount, usd: p.asset === "USDC" ? p.amount : null, chargedUsd: p.asset === "USDC" ? p.amount : null,
    tx: p.tx, onChain: true, link: p.link, fromChainOnly: true,
  });
  calls.sort((a, b) => b.at.localeCompare(a.at));
  return {
    generatedAt: new Date().toISOString(), payTo, logFile: writable ? "persistent" : "memory only", chainError,
    budget, names, calls: calls.slice(0, 2000),
  };
}
