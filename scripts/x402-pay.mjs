// Call a paid x402 endpoint on Hedera testnet, paying in USDC from a Hedera account. Example client for other agents.
//   node x402-pay.mjs <url> [json-body] [--hbar] [--key <idempotency-key>]
//   node x402-pay.mjs https://<gateway>/v1/quote '{"borrow":"USDC","amount":"5","explain":true}'
//   node x402-pay.mjs https://<gateway>/v1/chat/completions '{"messages":[{"role":"user","content":"hi"}]}'
// --hbar pays in native HBAR instead of USDC. --mainnet pays on hedera:mainnet (real money) instead of testnet. --key sends an Idempotency-Key: repeating the call replays the answer free.
// Payer: X402_PAYER_ACCOUNT_ID + X402_PAYER_PRIVATE_KEY (hex ECDSA), or --as <ROLE> to use <ROLE>_ACCOUNT_ID/_PRIVATE_KEY
// from .env (e.g. --as BORROWER_AGENT). The account must hold testnet USDC 0.0.429274 (faucet.circle.com).
// Prints the response body, then one JSON line on stderr with the settlement (payer, Hedera transaction id).
import dotenv from "dotenv";
import { payingFetch, settlementOf } from "./lib/x402-client.mjs";

dotenv.config({ path: new URL("../.env", import.meta.url), quiet: true });

const args = process.argv.slice(2);
const asIdx = args.indexOf("--as");
const role = asIdx >= 0 ? args.splice(asIdx, 2)[1] : null;
const keyIdx = args.indexOf("--key");
const idemKey = keyIdx >= 0 ? args.splice(keyIdx, 2)[1] : null;
const hbarIdx = args.indexOf("--hbar");
const asset = hbarIdx >= 0 ? (args.splice(hbarIdx, 1), "HBAR") : undefined;
const mainIdx = args.indexOf("--mainnet");
const network = mainIdx >= 0 ? (args.splice(mainIdx, 1), "hedera:mainnet") : "hedera:testnet";
const [url, body] = args;
if (!url) { console.error("usage: node x402-pay.mjs <url> [json-body] [--as ROLE]"); process.exit(1); }
const accountId = role ? process.env[`${role}_ACCOUNT_ID`] : process.env.X402_PAYER_ACCOUNT_ID;
const key = role ? process.env[`${role}_PRIVATE_KEY`] : process.env.X402_PAYER_PRIVATE_KEY;
if (!accountId || !key) { console.error("set X402_PAYER_ACCOUNT_ID and X402_PAYER_PRIVATE_KEY, or pass --as ROLE"); process.exit(1); }

const headers = { ...(body && { "content-type": "application/json" }), ...(idemKey && { "idempotency-key": idemKey }) };
const res = await payingFetch(accountId, key, { asset, network })(url, body ? { method: "POST", headers, body } : { method: "GET", headers });
const text = await res.text();
try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(text); }
const settlement = settlementOf(res);
console.error(JSON.stringify({ status: res.status, replayed: res.headers.get("idempotency-replayed") === "true", settlement }));
if (settlement?.transaction) console.error(`HashScan: https://hashscan.io/${settlement.network.split(":")[1]}/transaction/${settlement.transaction}`);
if (!res.ok) process.exitCode = 1;
