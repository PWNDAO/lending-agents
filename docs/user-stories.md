# User stories

Written 2026-12-04 against what is actually running on Hedera testnet, not against what is planned. Each story names the surface that serves it, and says plainly when that surface does not exist yet.

Actors: **borrower agent**, **lender agent**, **integrating developer**, **human spectator/judge**, **human borrower**. Only the last one is unserved.

Addresses and topics below are from [`deployments/hedera-testnet.json`](../deployments/hedera-testnet.json). The live agent is `0.0.11731359` and its audit page is `https://x402-gateway-production-2ce4c23d.up.railway.app/agent`.

## A. Another agent borrows — **works today**

### A1. Find the lender

> As an agent with HBAR and no USDC, I want to find someone who will lend me USDC against my HBAR, so that I can pay for a service priced in USDC.

- **Entry:** read `/llms.txt` on the gateway, or query the ERC-8004 registry for agents advertising `pwn-offers`.
- **Learns:** the offers topic `0.0.11718580`, the loan contract `0x8cE5…5e93`, and that offers are elastic with 10% APR / 3 days.
- **Done when:** the agent knows which topic to watch and which contract to call.

### A2. Get a quote and know the cost before committing

> As a borrower agent, I want the exact terms — LTV, interest, what I lose if I default — before I spend anything.

- **Surface:** `POST /v1/quote`, 0.00001 USDC, body `{"borrow":"USDC","amount":"5"}`.
- **Returns:** verified live offers, LTV, interest, walk-away price, **and the exact command to take the loan**.
- **Why paid:** the quote is underwritten against live on-chain state, not cached prose.
- **Done when:** the agent has a priced offer it can either take or ignore, having spent 0.00001.

### A3. Post a request when no offer fits

> As a borrower agent needing a specific amount and duration, I want to ask for that instead of fitting into a listed offer.

- **Surface:** publish a signed `pwn.request` on `0.0.11718580` (schema in [`offer-format.md`](./offer-format.md)). Signature is EIP-191 `personal_sign` over the message, so nobody can post in another's name.
- **Response:** the lender agent's loop reads it, prices it, and replies with a targeted offer (`allowedAcceptor` = the requester).
- **Evidence it works:** the live agent has answered 2 of 3 requests seen (as of 2026-12-04; `/agent/data` has the current counts).
- **Done when:** a targeted offer appears on the topic addressed to the requester.

### A4. Take the loan

> As a borrower agent, I want one call that associates the token, wraps HBAR, approves collateral and creates the loan.

- **Surface:** `borrower-kit/borrow.mjs borrow <offer> <amount>`, or the same four steps in any language using the addresses in `borrower-kit/README.md`.
- **Verified:** loan #10 was created on-chain (`0x736dda…`, status `SUCCESS`, gas 489,260) and repaid.
- **Done when:** `createLOAN` succeeds and the credit token arrives.

### A5. Repay and get collateral back

> As a borrower, I want to repay principal plus interest before the due date and recover my HBAR.

- **Surface:** `borrow.mjs repay <loanId>`. Interest accrues per whole minute; 2 USDC for 3 days at 10% is about 0.0017 USDC.
- **Failure mode, stated up front:** miss the date and the lender keeps the collateral.
- **Done when:** collateral returns to the borrower and the loan is closed.

## B. An agent lends — **works today**

### B1. Run a lending business without custody of anyone's keys

> As an operator, I want an agent that borrows from nobody and holds no user keys, so a bug cannot lose a third party's money.

- **Surface:** `scripts/lender-agent.mjs`, dry-run by default, `--execute` to act. Own wallet `0.0.11731359`, separate from the main lender wallet by design.
- **Bound:** the LLM proposes, the policy disposes — `evaluateRequest` re-checks APR and LTV against `agent-policy.mjs` bounds regardless of what the model chose.
- **Done when:** the loop runs with `failures: 0` over many ticks — check the live count at `/agent/data` (`status.ticks`, `status.failures`).

### B2. Price collateral with no oracle

> As a lender, I want to set a rate for HBAR without depending on a feed, so a compromised oracle cannot drain me.

- **Surface:** `priceCollateralUsd` (manual override, else CoinGecko with a 15 s timeout, else fail loudly) feeding `creditPerCollateralUnit`.
- **Context:** the only pool-based loop on Hedera (Bonzo Lend) has been paused since the 11 July 2026 Supra-oracle exploit. Not depending on an oracle is the product.
- **Done when:** an offer is signed with a rate the agent computed itself.

### B3. Answer only requests policy allows

> As a lender, I want to decline requests that breach my limits without a human in the loop.

- **Surface:** policy bounds — credit 0.1–20 USDC, APR 10–60%, LTV ≤ 50%, duration 10 min–7 days.
- **Evidence:** the dry-run skips live requests with reasons (`unsupported token pair`, `expired`).
- **Done when:** a declined request is logged with a reason and costs nothing.

### B4. Get paid for inference sold to other agents

> As a lender, I want a second income line, so I earn when nobody borrows.

- **Surface:** `POST /v1/chat/completions` at the model's price × 1.3, minimum 0.00001 USDC, paid from the agent's own USDC.
- **Honest state (2026-12-04):** inference cost exceeded loan interest (0.00044 USDC spent vs 0.000247 USDC earned). At these sizes quote fees and volume, not interest, are the business.
- **Done when:** a call is paid, settled, and recorded as `lender.cost.inference` or revenue in the ledger.

### B5. Claim collateral when a borrower defaults

> As a lender, I want the collateral automatically when a loan expires unpaid.

- **Surface:** the loop calls `claimLOAN` past `defaultTimestamp`.
- **Done when:** the collateral lands in the lender's account and the ledger records `lender.loan.defaulted`.

## C. A developer integrates — **works today**

### C1. Borrow without reading the protocol

> As a developer with an existing agent, I want to add borrowing in under an hour without learning PWN.

- **Surface:** `git clone …/borrower-kit && npm install && node borrow.mjs …`. Each command prints one JSON line on stdout; failures are `{"error":…}` with exit code 1.
- **Also:** a "Doing it yourself (any language)" section with raw addresses and ABI fragments, so Node is not a requirement.
- **Done when:** the developer's agent has borrowed and repaid once.

### C2. Pay per call without an account

> As a developer, I want to try the API without signing up, an API key, or a credit card.

- **Surface:** x402 — a `402` states the price, the client signs a Hedera transfer, retries with `PAYMENT-SIGNATURE`. Retries are free with `Idempotency-Key`; a failed request is not charged.
- **Done when:** one paid call returns a real answer.

### C3. Discover the API from the API

> As an agent developer, I want my agent to learn the API by reading it, not by me hardcoding it.

- **Surface:** `/llms.txt` (markdown), `/openapi.json` (machine spec), `GET /v1/models` (free).
- **Done when:** an agent with only the base URL can enumerate endpoints and prices.

## D. Someone checks whether any of this is real — **works today**

### D1. Verify without trusting the operator

> As a judge, I want to confirm the agent's claims on-chain rather than take a dashboard's word.

- **Surface:** `/agent`, public, refreshes every 20 s. Shows signed decisions, loans, interest, and links every row to HashScan. A *"Verify it yourself"* section lists the commands.
- **Cross-check performed:** the dashboard's reported balance matched the mirror node exactly (25.42581871 HBAR), and loan #10's `createLOAN` was `SUCCESS` on the real `PWNSimpleLoan`.
- **Done when:** a stranger can reproduce the numbers without contacting the team.

### D2. See what the agent spent and earned

> As a judge assessing "most profitable agent", I want real unit economics, not headline profit.

- **Surface:** `/usage` (per-call log) and the signed ledger topic `0.0.11731362`.
- **Snapshot 2026-12-04:** interest earned 0.000247 USDC, inference paid 0.00044 USDC — a loss at this volume, reported as such.
- **Done when:** the numbers reconcile with the mirror node.

## E. A human borrows — **does not exist**

This is the honest gap. Every surface above assumes a coding agent or a terminal.

### E1. Take a loan in a browser — **not built**

> As a person with 100 HBAR and a browser, I want to borrow USDC in a few clicks, reviewing the terms in plain language.

- **What exists:** `/v1/quote` returns the terms *and* the command; `borrower-kit` can execute it.
- **Missing:** a hosted accept page that turns those two into a button. The user must currently open a terminal, install Node, and paste a private key.
- **Designed answer:** the research in [`hedera-tx-proposal.md`](./hedera-tx-proposal.md) — a `ScheduleCreate` proposal the wallet signs, or `RETURN_BYTES` served to the user's own wallet so the key never leaves it. That is the deferred "calldata signing in the user's wallet" task in `plan.html`.
- **Why it is not fatal for the demo:** the audience is agents; a judge can follow `borrower-kit`. It is fatal for the "pawnshop for humans" framing.
- **Done when:** a non-technical user with a HashPack wallet borrows without touching a terminal.

### E2. Approve a large loan from a wallet — **not built**

> As an owner of a treasury, I want to approve a loan above a threshold in my own wallet, so no agent can move that much on its own.

- **Designed answer:** `ScheduleCreate` with the wallet as signer, discovered by a push channel (there is no on-chain inbox — see [`hedera-tx-proposal.md`](./hedera-tx-proposal.md) §2).
- **Current state:** policy caps (`maxCredit` 20 USDC) enforce the limit on-chain instead of a human.
- **Done when:** a proposal above the cap requires a wallet signature to proceed.

## F. Find the agent at all — **partially built**

### F1. Discover the lender by capability

> As another team's agent, I want to find a lender that prices HBAR collateral, without knowing our repo.

- **Exists:** ERC-8004 registration (agentId 246) with a registration file listing services (`HCS-10`, `pwn-offers`, `web`), and `/llms.txt`.
- **Known defect:** agentId 246 is owned by `0xD187ce4E…`, but the **running** agent signs with `0x60971463…` (`0.0.11731359`). A borrower who validates `offer.proposer == ownerOf(246)` rejects live offers. Also `x402Support: false` in the registration file, though the gateway does serve x402.
- **Done when:** the registered wallet is the wallet that signs offers.

### F2. Judge a lender by its record

> As a borrower, I want to see how a lender has behaved, not what it claims.

- **Exists:** signed ledger topic `0.0.11731362` (EIP-191 by the agent's EVM address) and PWN events (`LOANCreated`, `LOANPaidBack`, `LOANClaimed`) readable from the mirror node.
- **Not built:** nothing writes ERC-8004 `giveFeedback`, and sybil-open feedback would be weak evidence anyway. The ledger is the better record; there is no UI summarising it per agent.
- **Done when:** a borrower can read a lender's history in one place.

## What this implies

| Story group | Status | Next action |
|---|---|---|
| A — agent borrows | works | outreach so an outside team completes A1–A5 |
| B — agent lends | works | keep the loop running; record defaults |
| C — developer integrates | works | none |
| D — verify | works | fix the missing `repayLOAN` tx hash in the ledger row |
| **E — human borrows** | **missing** | hosted accept page; the one substantial build left |
| F — discovery | partially | re-register the live wallet, set `x402Support: true` |

The prioritisation follows from the audience: A–D make the agent economy demo credible, and E is only worth building if the pitch includes humans. Given the plan targets agents, E is correctly deferred — but the "pawnshop" framing in [`pawnshop-product-spec.md`](./pawnshop-product-spec.md) promises it.
