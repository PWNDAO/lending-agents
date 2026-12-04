// x402 client on Hedera testnet: a fetch that pays HTTP 402 challenges in USDC from a Hedera account (hex ECDSA key).
// Used by x402-pay.mjs and by the lender agent to pay the gateway for inference.
import { createRequire } from "module";
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { createClientHederaSigner } from "@x402/hedera";

// Use the Hiero SDK that @x402/hedera was built against, so its PrivateKey class matches.
const { PrivateKey } = createRequire(import.meta.resolve("@x402/hedera"))("@hiero-ledger/sdk");

export function payingFetch(accountId, privateKeyHex) {
  const signer = createClientHederaSigner(accountId, PrivateKey.fromStringECDSA(privateKeyHex), { network: "hedera:testnet" });
  return wrapFetchWithPayment(fetch, new x402Client().register("hedera:testnet", new ExactHederaScheme(signer)));
}

// The settlement the server reports in PAYMENT-RESPONSE: { success, payer, transaction, network }, or null.
export function settlementOf(response) {
  const header = response.headers.get("payment-response");
  return header ? decodePaymentResponseHeader(header) : null;
}
