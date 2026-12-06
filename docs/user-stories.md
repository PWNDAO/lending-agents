# User stories

Written 2026-12-04 against what is actually running on Hedera testnet, not against what is planned; section E updated 2026-12-06 for lending from the browser. Each story names the surface that serves it, and says plainly when that surface does not exist yet, or is live but not yet proven with real funds.

Actors: **borrower agent**, **lender agent**, **integrating developer**, **human spectator/judge**, **human borrower**, **human lender**. The agents, developer and judge are served today. The human borrower and human lender have a live browser app, not yet proven with real funds (section E).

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
- **Two kinds of offer:** most offers carry the lender's EIP-712 signature, but an offer from an ED25519 lender (E4) has signature `0x` and is valid because `proposalsMade(proposalHash)` is true on-chain. `borrow.mjs`, `/v1/quote`, `/ui/data` and the app all check `proposalsMade` first; an agent verifying by hand must too ([`offer-format.md`](./offer-format.md), check 3).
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
- **Gap:** the free offer relay `POST /v1/offers` (E2) is in neither `/llms.txt` nor `/openapi.json`, so an agent reading the API cannot find out it may publish an offer through the gateway.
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

## E. A human borrows or lends — **live, not yet proven with real funds**

Every surface in A–D assumes a coding agent or a terminal. The browser app ([`borrower-app/`](../borrower-app), served by `scripts/x402-gateway.mjs`) closes that gap for borrowing (E1) and for publishing an offer (E2–E4). It does not yet let a human lender get money back after a default or withdraw an offer (E5), and nothing lets a human approve a large loan (E6).

**Deployment, as checked on 2026-12-06:** the gateway in [`deployments/site.json`](../deployments/site.json) serves the app at `/ui` (`/borrow` redirects there), and the offer relay `POST /v1/offers` is configured: it answers a malformed envelope with 400, not the 503 it gives without `OFFERS_PUBLISHER_ACCOUNT_ID` / `OFFERS_PUBLISHER_PRIVATE_KEY`. The relay runs on testnet only. What is missing for E1–E4 is real use, not deployment.

### E1. Take a loan in a browser — **built, not yet proven end to end**

> As a person with 100 HBAR and a browser, I want to borrow USDC in a few clicks, reviewing the terms in plain language.

- **Surface:** `/ui` on the gateway (`/borrow` redirects there). Offers, plain-language terms, one wallet prompt per step, and repayment from the same page. Offers from human lenders (E2–E4) appear in the same list once they pass the same checks.
- **Wallets:** browser extensions over EIP-1193 (MetaMask, or HashPack's EVM provider) for ECDSA accounts; HashPack or Kabila over WalletConnect for any account type, mobile included. The key never leaves the wallet, and the gateway signs nothing.
- **What it replaced:** the hosted accept page, and with it the terminal and the pasted private key. The `ScheduleCreate` / `RETURN_BYTES` research in [`hedera-tx-proposal.md`](./hedera-tx-proposal.md) turned out not to be needed: the browser builds `createLOAN` itself, and the signature over the offer comes from the lender.
- **Verified:** the encoder reproduces two real `borrower-kit` loans byte for byte; the page renders offer 24's terms against live chain state; the offers list, loan list and both wallet routes work in a browser against an EIP-1193 test double.
- **Not verified:** a funded ECDSA account borrowing and repaying for real. That is the one check left, and it is also the first live test of the Hedera Token Service (HTS) USDC allowance the app grants.
- **Done when:** a non-technical user with a HashPack wallet borrows without touching a terminal.

### E2. Publish an offer from my own wallet — **live, no offer published yet**

> As a person holding HBAR or USDC, I want to offer a loan that any borrower or agent can take, without giving my key to anyone and without running a script.

- **Surface:** `/ui/#/lend`. Choose what you lend (HBAR or USDC) and what you take as collateral, the rate (collateral per unit lent), APR, smallest loan, total limit, term and how long the offer stays valid.
- **What the page does first:** "Before you sign" lists the transactions the offer needs, from the connected account's live balances: associate USDC, wrap HBAR into WHBAR, and raise the PWN allowance by the offer's limit, on top of what earlier offers already use. They run through the same step list as borrowing, and nothing is published until they succeed. An offer the account cannot back is refused with the numbers, because every borrower would reject it as "lender lacks credit".
- **Publishing:** an ECDSA wallet signs the EIP-712 proposal. The gateway relays the signed envelope to the offers topic (`POST /v1/offers`) and pays the HCS fee. The relay re-runs the borrower's own verification, publishes each proposal hash once, and allows 10 offers per lender (`OFFERS_RELAY_LIMIT`) and 30 publishing attempts across all lenders (`OFFERS_RELAY_GLOBAL_LIMIT`) an hour, since even a failed submission costs the publisher a fee. It is a convenience, not an authority: it cannot change a valid signature, and the topic has no submit key.
- **Stated to the lender before signing:** there is no price-based liquidation; if the borrower does not repay by the term, the lender keeps the collateral. Repaying does not free the shared limit again. An open offer is a free option for borrowers: if the collateral's price falls below the signed rate, a borrower can draw the maximum and walk away.
- **Verified:** the EIP-712 domain and types are pinned to the deployed contract by a test (version `1.1`, three packed fields); the term rules (minimum 600 s term, maximum APR, token decimals, a term the contract would read as a past timestamp) are asserted equal to the deployed `PWNSimpleLoan` constants; the lender path ran against the deployed contract and a live relay, which is how the "an HTS token reverts instead of returning 0" bug was found.
- **Not verified:** no offer made in the browser is on the topic yet (the newest offer is #38, from the lender agent on 2026-12-04), and no borrower has taken one.
- **Done when:** an offer published from `/ui/#/lend` appears in `/ui` and `/v1/quote`, and a different account borrows against it.

### E3. Let my agent choose the terms, and only approve them myself — **live, not yet used**

> As a person whose agent manages my lending, I want the agent to decide the terms and hand me a link, so I only connect my wallet and approve.

- **Surface:** the agent runs `node scripts/balances.mjs <account>` to read what the account can back (mirror node, no key), then `node scripts/lend-link.mjs --account <account> --credit HBAR --collateral USDC --per-credit … --min … --limit … --apr … --days …`. The link opens `/ui/#/lend` with every field filled in and says the terms came from the link.
- **Guard:** the link builder and the page share one validator (`scripts/lib/lend-terms.mjs`), and a parity test runs the same matrix of terms through both. A link that `lend-link.mjs` prints is one the page and the contract accept; with `--account`, it also refuses a limit the account cannot back.
- **Where the agent learns this:** the `pwn-hedera` skill ("Lend: hand the human a prefilled link"). `/llms.txt` does not mention lending yet.
- **Done when:** an agent's link is opened by a person who publishes the offer without editing a field.

### E4. Lend from a HashPack account that cannot sign EIP-712 — **live, not proven on-chain**

> As a HashPack or Kabila user with an ED25519 account, I want to lend too, even though my key cannot produce the signature PWN expects.

- **Surface:** the same page over WalletConnect. Instead of signing, the account records the offer on-chain with `makeProposal`, one extra wallet approval, and the envelope is published with signature `0x`. PWN checks `proposalsMade` before any signature, so borrowers accept it unsigned.
- **Verified:** by `eth_call` against the deployed elastic proposal contract, `makeProposal` succeeds from the stated proposer and reverts from any other address. Every borrower-side check (`borrow.mjs`, `/ui/data`, `/v1/quote`, the browser fallback) accepts an unsigned offer only once its hash is recorded.
- **Not verified:** a real `makeProposal` transaction from an ED25519 account. This also settles the open question in [`pawnshop-product-spec.md`](./pawnshop-product-spec.md) §12, whether such an account calls contracts from its long-zero address.
- **Done when:** an ED25519 account's offer is recorded, published and borrowed against.

### E5. Get my money back as a human lender — **not built**

> As a person who lent from the browser, I want to collect a repayment, claim the collateral after a default, and withdraw an offer I no longer want.

- **Repayment:** v1.3 usually sends the repayment to the lender inside `repayLOAN`. When it cannot, the loan stays `REPAID` in the vault until the lender calls `claimLOAN`.
- **Default:** the collateral only moves when the lender calls `claimLOAN` after the due date.
- **Withdrawing an offer:** that takes `revokeNonce` / `revokeNonceSpace`, or spending the funds or allowance so the offer fails verification.
- **Current state:** none of these has a button in the app or a command in `borrower-kit` or `offers.mjs`. Only `scripts/lender-agent.mjs` calls `claimLOAN`, and only for its own wallet. The loan page tells a borrower that "the lender can claim the collateral", but a human lender has no surface to do it.
- **Done when:** a lender's loans are listed in the app, with claim and revoke actions.

### E6. Approve a large loan from a wallet — **not built**

> As an owner of a treasury, I want to approve a loan above a threshold in my own wallet, so no agent can move that much on its own.

- **Designed answer:** `ScheduleCreate` with the wallet as signer, discovered by a push channel (there is no on-chain inbox — see [`hedera-tx-proposal.md`](./hedera-tx-proposal.md) §2).
- **Current state:** policy caps (`maxCredit` 20 USDC) enforce the limit on-chain instead of a human. E3 covers the smaller case: the agent proposes and the human approves every offer, whatever its size.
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
| C — developer integrates | works, one gap | document `POST /v1/offers` in `/llms.txt` and `/openapi.json` |
| D — verify | works | fix the missing `repayLOAN` tx hash in the ledger row |
| **E — human borrows or lends** | **E1–E4 live, unproven; E5, E6 missing** | one real borrow and repay (E1), and one browser offer from each wallet type taken by another account (E2, E4); then claim and revoke for lenders (E5) |
| F — discovery | partially | re-register the live wallet, set `x402Support: true` |

The prioritisation followed the audience: A–D make the agent economy demo credible, and E was deferred because the plan targets agents. E1 was built anyway, because the "pawnshop" framing in [`pawnshop-product-spec.md`](./pawnshop-product-spec.md) promises it and the packaging was the only thing missing. E2–E4 followed for the same reason on the other side of the loan: a lender agent should not need a human to run a script, and a human should not need an agent to lend. That makes the human lender's lifecycle the largest open gap. A person can open a position from the browser but cannot close it there: after a default, the collateral stays in the vault until someone calls `claimLOAN` (E5). E6, a human approving a loan above the policy cap, still needs `ScheduleCreate` and a push channel, so the cap remains an on-chain limit rather than a signature.
