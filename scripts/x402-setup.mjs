// Get a Hedera testnet account ready to pay the x402 gateway: checks the account, associates USDC if needed, prints
// balances and what is still missing. Optionally asks the gateway for a price (no payment is made).
//   X402_PAYER_ACCOUNT_ID=0.0.x X402_PAYER_PRIVATE_KEY=0x… node x402-setup.mjs [gateway-url]
//   node x402-setup.mjs [gateway-url] --as BORROWER_AGENT      # <ROLE>_ACCOUNT_ID / _PRIVATE_KEY from .env
// The association is the only transaction it sends (about 0.05 USD in HBAR, paid by the account).
import { Client, PrivateKey, AccountId, TokenAssociateTransaction } from "@hiero-ledger/sdk";
import dotenv from "dotenv";

dotenv.config({ path: new URL("../.env", import.meta.url), quiet: true });

const USDC = "0.0.429274";
const MIRROR = process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const DEFAULT_GATEWAY = "https://x402-gateway-production-2ce4c23d.up.railway.app";

const args = process.argv.slice(2);
const asIdx = args.indexOf("--as");
const role = asIdx >= 0 ? args.splice(asIdx, 2)[1] : null;
const gateway = (args[0] ?? process.env.X402_GATEWAY_URL ?? DEFAULT_GATEWAY).replace(/\/$/, "");
const accountId = role ? process.env[`${role}_ACCOUNT_ID`] : process.env.X402_PAYER_ACCOUNT_ID;
const keyHex = role ? process.env[`${role}_PRIVATE_KEY`] : process.env.X402_PAYER_PRIVATE_KEY;
if (!accountId || !keyHex) {
  console.error("set X402_PAYER_ACCOUNT_ID and X402_PAYER_PRIVATE_KEY (hex ECDSA), or pass --as ROLE.\n"
    + "No account yet? Create an ECDSA testnet account at https://portal.hedera.com");
  process.exit(1);
}
const mirror = async (path) => {
  const r = await fetch(MIRROR + path);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`mirror ${r.status} ${path}`);
  return r.json();
};

// 1. The account exists and the key is ECDSA and matches it.
const account = await mirror(`/api/v1/accounts/${accountId}`);
if (!account) { console.error(`account ${accountId} not found on Hedera testnet`); process.exit(1); }
let key;
try { key = PrivateKey.fromStringECDSA(keyHex); } catch { console.error("private key is not a hex ECDSA key"); process.exit(1); }
if (account.key?._type !== "ECDSA_SECP256K1" || !account.key.key.endsWith(key.publicKey.toStringRaw())) {
  console.error(`the key does not match ${accountId} (account key type ${account.key?._type}); x402 needs the account's ECDSA key`);
  process.exit(1);
}
const hbar = account.balance.balance / 1e8;
console.log(`account  ${accountId}  ${account.evm_address}  ${hbar} HBAR`);

// 2. USDC association (the Circle faucet refunds to accounts that rely on automatic association).
let usdc = (await mirror(`/api/v1/accounts/${accountId}/tokens?token.id=${USDC}`))?.tokens?.[0];
if (!usdc) {
  if (hbar < 0.5) { console.error(`USDC ${USDC} is not associated and the account has too little HBAR to associate it; get HBAR at https://portal.hedera.com/faucet`); process.exit(1); }
  const client = Client.forTestnet().setOperator(AccountId.fromString(accountId), key);
  try {
    const tx = await new TokenAssociateTransaction().setAccountId(accountId).setTokenIds([USDC]).freezeWith(client).sign(key);
    const resp = await tx.execute(client);
    console.log(`USDC     associated (${(await resp.getReceipt(client)).status}, ${resp.transactionId})`);
  } finally { client.close(); }
  usdc = { balance: 0 };
} else console.log("USDC     associated");
const usdcBalance = usdc.balance / 1e6;
console.log(`USDC     ${usdcBalance} (${USDC})`);

// 3. What the gateway would charge (an unpaid request returns 402 with the price; nothing is paid).
try {
  const info = await (await fetch(gateway + "/")).json();
  const r = await fetch(gateway + "/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }], max_tokens: 200 }) });
  const req = r.headers.get("payment-required");
  const accept = req ? JSON.parse(Buffer.from(req, "base64").toString()).accepts?.[0] : null;
  console.log(`gateway  ${gateway}  (${info.network ?? "hedera:testnet"}, payTo ${accept?.payTo ?? info.payTo ?? "?"})`);
  if (accept) console.log(`price    "Hello" with max_tokens 200: ${Number(accept.amount) / 1e6} USDC; guide: ${gateway}/llms.txt`);
  else console.log(`price    no 402 from the gateway (status ${r.status})`);
} catch (e) { console.log(`gateway  ${gateway} unreachable: ${e.message}`); }

if (usdcBalance === 0 && hbar >= 1) console.log(`\nready to pay in HBAR: node x402-pay.mjs ${gateway}/v1/chat/completions '{"messages":[{"role":"user","content":"Hello"}],"max_tokens":200}' --hbar`
  + `\nfor USDC: get testnet USDC at https://faucet.circle.com (network Hedera Testnet, address ${accountId})`);
else if (usdcBalance === 0) console.log(`\nnext: get HBAR at https://portal.hedera.com/faucet or testnet USDC at https://faucet.circle.com (network Hedera Testnet, address ${accountId}), then run this again`);
else console.log(`\nready: node x402-pay.mjs ${gateway}/v1/chat/completions '{"messages":[{"role":"user","content":"Hello"}],"max_tokens":200}'`);
