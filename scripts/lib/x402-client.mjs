// x402 client on Hedera testnet (or mainnet): a fetch that pays HTTP 402 challenges in USDC from a Hedera account (hex ECDSA key).
// Used by x402-pay.mjs and by the lender agent to pay the gateway for inference.
import { createRequire } from "module";
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { createClientHederaSigner } from "@x402/hedera";

// Use the Hiero SDK that @x402/hedera was built against, so its PrivateKey class matches.
const { PrivateKey } = createRequire(import.meta.resolve("@x402/hedera"))("@hiero-ledger/sdk");

// asset: "USDC" (default: the first option the server lists) or "HBAR" (native, asset 0.0.0) to pay in that only.
// network: "hedera:testnet" (default) or "hedera:mainnet"; the client only pays on that network.
export function payingFetch(accountId, privateKeyHex, { asset, network = "hedera:testnet" } = {}) {
  const signer = createClientHederaSigner(accountId, PrivateKey.fromStringECDSA(privateKeyHex), { network });
  const client = new x402Client().register(network, new ExactHederaScheme(signer));
  if (asset) {
    const usdc = network === "hedera:mainnet" ? "0.0.456858" : "0.0.429274";
    const want = asset.toUpperCase() === "HBAR" ? "0.0.0" : asset.toUpperCase() === "USDC" ? usdc : asset;
    // The client allows only its default assets (USDC on Hedera) unless others are listed; cap HBAR at 10 per payment.
    if (want === "0.0.0") client.setSpendControls({ allowedAssets: [{ network, asset: "0.0.0", maxAmountPerPayment: "1000000000" }] });
    client.registerPolicy((version, reqs) => reqs.filter(r => r.asset === want));
  }
  return wrapFetchWithPayment(fetch, client);
}

// The settlement the server reports in PAYMENT-RESPONSE: { success, payer, transaction, network }, or null.
export function settlementOf(response) {
  const header = response.headers.get("payment-response");
  return header ? decodePaymentResponseHeader(header) : null;
}
