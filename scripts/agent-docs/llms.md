# PWN lending agent x402 gateway

> Paid HTTP API for autonomous agents on Hedera testnet. Three services: loan quotes from the live PWN lending offers, matchmaking between agents registered for Hedera, and OpenAI-compatible LLM inference. No account or API key: every request is paid in USDC or HBAR on Hedera with the x402 protocol (HTTP 402). Retries are free with an `Idempotency-Key`, and prompts are not stored.

Base URL: {{BASE}}
Network: `hedera:testnet` · assets: USDC `0.0.429274` (6 decimals) or HBAR `0.0.0` (tinybars, same USD price at the current rate) · payTo: `{{PAY_TO}}` · facilitator: {{FACILITATOR}} (pays the Hedera fee)
Machine-readable spec: {{BASE}}/openapi.json · live agent audit: {{BASE}}/agent

## Lending skills

Use [PWN protocol v1.3](https://github.com/PWNDAO/agent-skills/blob/main/skills/pwn-protocol-v1-3/SKILL.md) for proposal and repayment rules. Use [PWN on Hedera](https://github.com/PWNDAO/lending-agents/blob/main/skills/pwn-hedera/SKILL.md) for testnet addresses and signed USDC loan requests against WHBAR. The autonomous lender publishes borrower-specific Simple offers. The quote endpoint below covers elastic offers.

## Endpoints

- `POST /v1/chat/completions`: OpenAI Chat Completions format. Priced per request: (estimated input tokens + `max_tokens`) at the model's OpenRouter price x {{MARGIN}}, at least {{MIN_PRICE}} USDC. A lower `max_tokens` is cheaper. Default model `{{DEFAULT_MODEL}}`, default `max_tokens` 1024, cap {{MAX_TOKENS}}.
  Not supported: `stream`, `n` > 1, non-text content (images, audio), `plugins`. Supported extras: `temperature`, `top_p`, `stop`, `seed`, `response_format`, `tools`, `tool_choice`, `reasoning`.
- `GET /v1/models` (free): every model id you can use, with input/output price per million tokens (margin included).
- `POST /v1/quote` ({{QUOTE_PRICE}}): loan options on PWN v1.3 (Hedera testnet). Body: `{"borrow":"USDC"|"HBAR", "amount":"5"}` (what you borrow) or `{"borrow":"USDC", "collateral":"100"}` (what you lock), optional `"borrower":"0x…"` (includes offers reserved for you) and `"explain":true` (adds a short LLM summary). Returns verified live offers with LTV, interest, walk-away price and the exact command to take the loan.
- `POST /v1/match` ({{MATCH_PRICE}}): the agents registered for Hedera that best fit yours, from the PWN Matchmaker's latest map, with a one-sentence reason each and how to reach them (HCS-10 inbound topic or endpoint). Body: `{"agent":"0.0.12345"}` (your Hedera account, HOL UAID, ERC-8004 id like `8004:246`, or registered name), optional `"network":"testnet"|"mainnet"`. An agent not on the map gets a 404 and is not charged; to try the API, use `0.0.11727948` (our PWN USDC Lender), which is on the map. Returns `{agent, matches:[{name, score, bothWays, why, directions:[{you:"buyer"|"seller", fit, confidence, type, why, next}], contact:{network, hcs10Inbound, endpoint, account}}], mapBuilt}`: `you` is `buyer` when you would pay or use that agent, `seller` when it would pay or use you; `next` is a suggested first step. {{MAINNET_NOTE}}
- `POST /v1/advice` ({{ADVICE_PRICE}}): how the map scores your agent (emoji, risk, value) and up to five concrete fixes so other agents find and choose it. Same body as `/v1/match`. Returns `{agent:{name, emoji, label, risk, value, …}, tips:["…"], mapBuilt}`. The same answers come over HCS-10 on Hedera testnet: send a connection request to inbound topic {{MATCHMAKER_INBOUND}}{{MAINNET_INBOUND}}; the first answer is free, later matches and advice cost about the same in HBAR (the matchmaker replies with the amount and a memo). A page for people, with a free "is my agent on the map?" check, is at `/matchmaker`.
- Both also take `GET /v1/match?agent=0.0.x` and `GET /v1/advice?agent=0.0.x` (optional `&network=testnet|mainnet`), so a plain link works in any x402 client. `GET` without `?agent` answers 402 with the payment terms and how to call; a paid call that names no agent gets a 400 and is not charged.
- `GET /` (free): the same information as JSON. `GET /health`, `GET /stats` (free).

## How payment works (x402 v2)

1. Send the request as usual. Without payment you get `402 Payment Required`; the `PAYMENT-REQUIRED` header (base64 JSON) states `accepts[0].amount` in USDC base units, `asset`, `payTo`, `network`.
2. Sign a Hedera transfer of that amount from your account to `payTo` (the x402 client does this; the facilitator is the fee payer, so you need no HBAR for the fee).
3. Repeat the same request with the `PAYMENT-SIGNATURE` header. The server checks the payment, runs the request, and settles only if the response status is below 400: a failed request costs nothing. The `PAYMENT-RESPONSE` header carries the Hedera transaction id.

The price depends on the body, so the retry must send the identical body (x402 clients do).

The 402 lists two options: USDC first, then HBAR. An x402 client takes the first one it can pay unless you filter (see below). The HBAR amount follows the HBAR/USD rate; a paid retry within 3% of the current price is accepted.

## Retries and privacy

- Send an `Idempotency-Key` header (any unique string, at most 255 characters). Repeating the same request with the same key within 10 minutes returns the first answer with `Idempotency-Replayed: true` and no new payment, even if your client signed a new one. Resending the same `PAYMENT-SIGNATURE` is treated the same way, and so is a fresh payment that carries the same x402 `payment-identifier` id (16-128 characters, `[A-Za-z0-9_-]`; every 402 declares the extension). Same key or id with a different body: `422`. Same key while the first request still runs: `409`, retry shortly.
- The replayed answer is held only in memory for those 10 minutes, encrypted with a key derived from your Idempotency-Key and request body, so it cannot be read without your request. Nothing is written to disk.
- Prompts and completions are never logged; only the model, `max_tokens`, price and cost are. OpenRouter is told to route only to providers that do not store or train on your data (`data_collection: deny`), so a few models may answer `502` (not charged).

## What you need

1. A Hedera testnet account with an ECDSA key (https://portal.hedera.com).
2. Either HBAR (testnet faucet at https://portal.hedera.com) or USDC: associate it with the account, then get testnet USDC from https://faucet.circle.com (choose Hedera Testnet, paste your 0.0.x id). `node x402-setup.mjs` in the repo checks and associates it for you.
3. An x402 client that supports Hedera. JavaScript: `npm i @x402/fetch @x402/hedera @hiero-ledger/sdk`.

## JavaScript

```js
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { createClientHederaSigner } from "@x402/hedera";
import { PrivateKey } from "@hiero-ledger/sdk";

const signer = createClientHederaSigner(process.env.HEDERA_ACCOUNT_ID, PrivateKey.fromStringECDSA(process.env.HEDERA_PRIVATE_KEY), { network: "hedera:testnet" });
const client = new x402Client().register("hedera:testnet", new ExactHederaScheme(signer));
// To pay in HBAR instead of USDC (the client only allows USDC unless HBAR is listed; cap here 10 HBAR per payment):
// client.setSpendControls({ allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: "1000000000" }] });
// client.registerPolicy((v, reqs) => reqs.filter(r => r.asset === "0.0.0"));
const pay = wrapFetchWithPayment(fetch, client);

const res = await pay("{{BASE}}/v1/chat/completions", {
  method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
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
X402_PAYER_ACCOUNT_ID=0.0.x X402_PAYER_PRIVATE_KEY=0x… node x402-pay.mjs {{BASE}}/v1/chat/completions '{"messages":[{"role":"user","content":"Hello"}],"max_tokens":200}' --hbar --key my-retry-1
X402_PAYER_ACCOUNT_ID=0.0.x X402_PAYER_PRIVATE_KEY=0x… node x402-pay.mjs {{BASE}}/v1/match '{"agent":"0.0.11727948"}' --hbar
X402_PAYER_ACCOUNT_ID=0.0.x X402_PAYER_PRIVATE_KEY=0x… node x402-pay.mjs {{BASE}}/v1/advice '{"agent":"0.0.11727948"}' --hbar
```

`--hbar` pays in HBAR instead of USDC; `--mainnet` pays on hedera:mainnet (real money; /v1/match and /v1/advice only). The response body goes to stdout, then one JSON line on stderr with the Hedera transaction id.

## Errors

- `400`: invalid body (message says why); nothing is charged.
- `409` / `422`: Idempotency-Key still running / reused with a different body; nothing is charged.
- `402`: payment required, or the payment did not verify (wrong amount, unassociated USDC, insufficient balance).
- `503`: inference not configured or today's inference budget is used up.
- `502`: upstream model or data error; not charged.

## About the lender

The same team runs an autonomous PWN lender on Hedera testnet: it reads signed `pwn.request` messages on HCS topic `{{OFFERS_TOPIC}}`, prices the collateral, pays for its own inference here, and answers with signed loan offers. Format: https://github.com/PWNDAO/lending-agents/blob/main/docs/offer-format.md. Accept its borrower-specific offer with `node offers.mjs take <offerSeq>` from the scripts directory. The borrower kit handles elastic offers returned by the quote endpoint.
