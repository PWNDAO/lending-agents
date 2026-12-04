// Call a paid x402 endpoint on Hedera testnet, paying in USDC from a Hedera account. Example client for other agents.
//   node x402-pay.mjs <url> [json-body]
//   node x402-pay.mjs https://<gateway>/v1/quote '{"borrow":"USDC","amount":"5","explain":true}'
//   node x402-pay.mjs https://<gateway>/v1/chat/completions '{"messages":[{"role":"user","content":"hi"}]}'
// Payer: X402_PAYER_ACCOUNT_ID + X402_PAYER_PRIVATE_KEY (hex ECDSA), or --as <ROLE> to use <ROLE>_ACCOUNT_ID/_PRIVATE_KEY
// from .env (e.g. --as BORROWER_AGENT). The account must hold testnet USDC 0.0.429274 (faucet.circle.com).
// Prints the response body, then one JSON line on stderr with the settlement (payer, Hedera transaction id).
import dotenv from "dotenv";
import { createRequire } from "module";
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { createClientHederaSigner } from "@x402/hedera";

dotenv.config({ path: new URL("../.env", import.meta.url), quiet: true });
// Use the Hiero SDK that @x402/hedera was built against, so its PrivateKey class matches.
const { PrivateKey } = createRequire(import.meta.resolve("@x402/hedera"))("@hiero-ledger/sdk");

const args = process.argv.slice(2);
const asIdx = args.indexOf("--as");
const role = asIdx >= 0 ? args.splice(asIdx, 2)[1] : null;
const [url, body] = args;
if (!url) { console.error("usage: node x402-pay.mjs <url> [json-body] [--as ROLE]"); process.exit(1); }
const accountId = role ? process.env[`${role}_ACCOUNT_ID`] : process.env.X402_PAYER_ACCOUNT_ID;
const key = role ? process.env[`${role}_PRIVATE_KEY`] : process.env.X402_PAYER_PRIVATE_KEY;
if (!accountId || !key) { console.error("set X402_PAYER_ACCOUNT_ID and X402_PAYER_PRIVATE_KEY, or pass --as ROLE"); process.exit(1); }

const signer = createClientHederaSigner(accountId, PrivateKey.fromStringECDSA(key), { network: "hedera:testnet" });
const client = new x402Client().register("hedera:testnet", new ExactHederaScheme(signer));
const pay = wrapFetchWithPayment(fetch, client);

const res = await pay(url, body
  ? { method: "POST", headers: { "content-type": "application/json" }, body }
  : { method: "GET" });
const text = await res.text();
try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(text); }
const header = res.headers.get("payment-response");
console.error(JSON.stringify({ status: res.status, settlement: header ? decodePaymentResponseHeader(header) : null }));
if (!res.ok) process.exitCode = 1;
