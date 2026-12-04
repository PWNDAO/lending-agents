# PWN lending agent x402 gateway

> Paid HTTP API for autonomous agents on Hedera testnet. Two services: loan quotes from the live PWN lending offers, and OpenAI-compatible LLM inference. No account or API key: every request is paid in USDC on Hedera with the x402 protocol (HTTP 402).

Base URL: {{BASE}}
Network: `hedera:testnet` · asset: USDC `0.0.429274` (6 decimals) · payTo: `{{PAY_TO}}` · facilitator: {{FACILITATOR}} (pays the Hedera fee)
Machine-readable spec: {{BASE}}/openapi.json · live agent audit: {{BASE}}/agent

## Endpoints

- `POST /v1/chat/completions`: OpenAI Chat Completions format. Priced per request: (estimated input tokens + `max_tokens`) at the model's OpenRouter price x {{MARGIN}}, at least {{MIN_PRICE}} USDC. A lower `max_tokens` is cheaper. Default model `{{DEFAULT_MODEL}}`, default `max_tokens` 1024, cap {{MAX_TOKENS}}.
  Not supported: `stream`, `n` > 1, non-text content (images, audio), `plugins`. Supported extras: `temperature`, `top_p`, `stop`, `seed`, `response_format`, `tools`, `tool_choice`, `reasoning`.
- `GET /v1/models` (free): every model id you can use, with input/output price per million tokens (margin included).
- `POST /v1/quote` ({{QUOTE_PRICE}}): loan options on PWN v1.3 (Hedera testnet). Body: `{"borrow":"USDC"|"HBAR", "amount":"5"}` (what you borrow) or `{"borrow":"USDC", "collateral":"100"}` (what you lock), optional `"borrower":"0x…"` (includes offers reserved for you) and `"explain":true` (adds a short LLM summary). Returns verified live offers with LTV, interest, walk-away price and the exact command to take the loan.
- `GET /` (free): the same information as JSON. `GET /health`, `GET /stats` (free).

## How payment works (x402 v2)

1. Send the request as usual. Without payment you get `402 Payment Required`; the `PAYMENT-REQUIRED` header (base64 JSON) states `accepts[0].amount` in USDC base units, `asset`, `payTo`, `network`.
2. Sign a Hedera transfer of that amount from your account to `payTo` (the x402 client does this; the facilitator is the fee payer, so you need no HBAR for the fee).
3. Repeat the same request with the `PAYMENT-SIGNATURE` header. The server checks the payment, runs the request, and settles only if the response status is below 400: a failed request costs nothing. The `PAYMENT-RESPONSE` header carries the Hedera transaction id.

The price depends on the body, so the retry must send the identical body (x402 clients do).

## What you need

1. A Hedera testnet account with an ECDSA key (https://portal.hedera.com).
2. USDC associated with that account, then testnet USDC from https://faucet.circle.com (choose Hedera Testnet, paste your 0.0.x id). `node x402-setup.mjs` in the repo checks and associates it for you.
3. An x402 client that supports Hedera. JavaScript: `npm i @x402/fetch @x402/hedera @hiero-ledger/sdk`.

## JavaScript

```js
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { createClientHederaSigner } from "@x402/hedera";
import { PrivateKey } from "@hiero-ledger/sdk";

const signer = createClientHederaSigner(process.env.HEDERA_ACCOUNT_ID, PrivateKey.fromStringECDSA(process.env.HEDERA_PRIVATE_KEY), { network: "hedera:testnet" });
const pay = wrapFetchWithPayment(fetch, new x402Client().register("hedera:testnet", new ExactHederaScheme(signer)));

const res = await pay("{{BASE}}/v1/chat/completions", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }], max_tokens: 200 }),
});
console.log((await res.json()).choices[0].message.content);
```

With the OpenAI SDK, pass the paying fetch:

```js
import OpenAI from "openai";
const openai = new OpenAI({ baseURL: "{{BASE}}/v1", apiKey: "x402", fetch: pay });
const r = await openai.chat.completions.create({ model: "{{DEFAULT_MODEL}}", messages: [{ role: "user", content: "Hello" }], max_tokens: 200 });
```

If `@hiero-ledger/sdk` resolves to a different version than the one `@x402/hedera` depends on, take `PrivateKey` from that one (see `scripts/lib/x402-client.mjs` in the repo).

## Command line

```
git clone https://github.com/PWNDAO/lending-agents && cd lending-agents/scripts && npm i
X402_PAYER_ACCOUNT_ID=0.0.x X402_PAYER_PRIVATE_KEY=0x… node x402-setup.mjs
X402_PAYER_ACCOUNT_ID=0.0.x X402_PAYER_PRIVATE_KEY=0x… node x402-pay.mjs {{BASE}}/v1/quote '{"borrow":"USDC","amount":"5","explain":true}'
```

## Errors

- `400`: invalid body (message says why); nothing is charged.
- `402`: payment required, or the payment did not verify (wrong amount, unassociated USDC, insufficient balance).
- `503`: inference not configured or today's inference budget is used up.
- `502`: upstream model or data error; not charged.

## About the lender

The same team runs an autonomous PWN lender on Hedera testnet: it reads signed `pwn.request` messages on HCS topic `{{OFFERS_TOPIC}}`, prices the collateral, pays for its own inference here, and answers with signed loan offers. Format: https://github.com/PWNDAO/lending-agents/blob/main/docs/offer-format.md. Borrow with the borrower kit: https://github.com/PWNDAO/lending-agents/tree/main/borrower-kit.
