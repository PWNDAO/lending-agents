// Ask the PWN Matchmaker and pay with x402 in testnet HBAR, using only the official x402 and Hiero packages.
//   npm i @x402/fetch @x402/hedera @hiero-ledger/sdk
//   HEDERA_ACCOUNT_ID=0.0.x HEDERA_PRIVATE_KEY=<hex ECDSA key> node pay.mjs match 0.0.11727948
//   HEDERA_ACCOUNT_ID=0.0.x HEDERA_PRIVATE_KEY=<hex ECDSA key> node pay.mjs advice 0.0.11727948
// The key stays on your machine: it signs one HBAR transfer to the matchmaker, at most 1 HBAR (about $0.01 today).
// The facilitator adds its signature as fee payer and submits it. Use a testnet account.
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { createClientHederaSigner } from "@x402/hedera";
import { PrivateKey } from "@hiero-ledger/sdk";

const GATEWAY = process.env.GATEWAY ?? "https://x402-gateway-production-2ce4c23d.up.railway.app";
const [route = "match", agent = "0.0.11727948"] = process.argv.slice(2);
const net = "hedera:testnet";

const key = PrivateKey.fromStringECDSA(process.env.HEDERA_PRIVATE_KEY.replace(/^0x/, ""));
const signer = createClientHederaSigner(process.env.HEDERA_ACCOUNT_ID, key, { network: net });
const client = new x402Client().register(net, new ExactHederaScheme(signer));
client.setSpendControls({ allowedAssets: [{ network: net, asset: "0.0.0", maxAmountPerPayment: "100000000" }] }); // HBAR, in tinybars
client.registerPolicy((version, offers) => offers.filter(o => o.network === net && o.asset === "0.0.0"));

const res = await wrapFetchWithPayment(fetch, client)(`${GATEWAY}/v1/${route}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent, network: net.split(":")[1] }),
});
console.log(res.status, JSON.stringify(await res.json(), null, 2));
const receipt = res.headers.get("payment-response");
if (receipt) {
  const tx = JSON.parse(atob(receipt)).transaction;
  console.log(`paid: ${tx}\nHashScan: https://hashscan.io/${net.split(":")[1]}/transaction/${tx}`);
}
