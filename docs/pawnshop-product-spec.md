# Specialist lending agent — product spec

**Build target:** ETHGlobal Agentic Markets, Hedera submission, due 2026-12-06.
**Can build from this doc now.** Pinned to `pwn_protocol@4f6c851` (v1.3) via [`deployments/hedera-testnet.json`](../deployments/hedera-testnet.json).

PWN is a peer-to-peer loan protocol. The lender signs an offer off-chain; the borrower submits it in `createLOAN`; collateral sits in the loan contract until the borrower repays or the lender claims it after default. Background: [`pwn-protocol.md`](./pwn-protocol.md) (its v1.5 material does not apply — v1.3 is what runs on Hedera).

This spec defines a **specialist lending agent**: it lends its own capital to borrowers against whitelisted collateral, prices that collateral itself with no oracle, and sells the signed quote over x402.

## 1. Scope

The agent is a **lender**. It holds seed capital, signs EIP-712 offers against its own view of collateral, and earns interest on repayment. It also sells the signature itself, so it earns when nobody borrows.

Two things it is not:

- **Not a custodian.** PWN cannot seize assets. Only the borrower can start a loan, so the agent's only route to collateral is `claimLOAN` after default. The "pawn" is the lockup — collateral sits in `PWNSimpleLoan` until repayment or default.
- **Not a general asset scanner.** Native HBAR must be wrapped to WHBAR first, HTS NFTs are unusable, and arbitrary tokens are dangerous because PWN pools all collateral of one token together — a transfer-fee token leaves the pool short and the last borrower to repay fails. Details in [`hedera-compatibility.md`](./hedera-compatibility.md). The scan exists to **underwrite and size**, over two whitelisted plain tokens (§4).

## 2. Build order

Most of the original plan landed on `origin/main` while this spec was in review. What is left:

| # | Task | Owner | Done when |
|---|---|---|---|
| 0 | **Reach out to named teams** about borrowing | *unassigned — pick today* | one outside team has a funded account and has borrowed |
| 1 | **Fix `pwn.mjs` ABI loading** (§10) | *unassigned* — small | `node scripts/lender-agent.mjs --once` runs in a fresh clone with no `contracts/out` |
| 2 | **`nonceSpace` from chain** (§10) | *unassigned* — small | offers survive a `revokeNonceSpace()` |
| 3 | **Elastic end-to-end with USDC/WHBAR** | *unassigned* | loan created and repaid between `0.0.11717007` and `0.0.11717013`; tx IDs in README |
| 4 | **`README.md`** — still unassigned in the plan | *unassigned* | publishes unit economics, not headline profit |
| 5 | **Demo video** (< 5 min) | *unassigned* | recorded |

Done already, on `origin/main`: the agent loop (`lender-agent.mjs`, including `claimLOAN`), the pricing policy and LLM layer, the x402 quote gateway, Elastic support in `pwn.mjs`, `borrower-kit/`, HCS-10 discovery, and ERC-8004 registration (lender `agentId` 246, borrower 247).

## 3. Changes to `plan.html`

The spec overrides these plan items. Do not build them.

| Plan item | Status | Why |
|---|---|---|
| "Fee collector = the agent; turn on the fee in PWN config" | **dropped** | fee applies to every lender on the shared deployment and is paid by the lender, so it is not income (§6) |
| Collateral "HBAR/HBARX" | **kept, narrowed** | WHBAR only; native HBAR must be wrapped first |
| "Multisig / account abstraction" (Skas, in progress) | **deferred** | on-chain caps already guard the demo; the research is in `hedera-tx-proposal.md` |
| "Identity and discovery: ENS, ERC-8004 / HCS-14" | **done, HCS-10 + ERC-8004 + x402** | registries live on testnet, both agents registered; ENS dropped (§7) |
| Dashboard | **done** | `scripts/market-ui.mjs` + `market-ui/index.html` shipped |
| ENS track ($5k) | **dropped** | not mentioned anywhere else in the plan |
| `/valuation` endpoint | **dropped**, folded into `/quote` | an unsigned valuation commits to nothing |
| "Adaptive behavior based on balance" | **kept** | lives in the pricing policy's bounds (§5) |
| Agent pays for its own inference over x402 | **kept, unscoped** | not specified here; whoever owns §4 takes it |

## 4. Collateral and counterparties

Credit is **Circle testnet USDC `0.0.429274`** (6 decimals; freeze key present but unfrozen by default, no KYC, no pause, no custom fees). Collateral is **WHBAR**, token `0.0.15058` (8 decimals), wrapped through the contract at `0.0.15057` (`0x0000000000000000000000000000000000003ad1`, has `deposit()`).

Not `tUSD`/`tCOL`: those come from the team deployer, so an outside borrower holding them visibly got them from us on HashScan. USDC and WHBAR are faucet-obtainable.

Both must go into `deployments/hedera-testnet.json` with EVM addresses — the code works in EVM addresses, and the plan claims that file holds every address.

## 5. The offer primitive

Use **Elastic** proposals. `creditPerCollateralUnit` is a rate, so one signed offer covers a range of borrow sizes, and the expensive on-chain action — the HTS `approve` at 727,032 gas (~1.25 HBAR) — is amortised over a whole credit budget instead of paid per offer.

Five constraints:

1. **Credit is not revolving.** `utilizeCredit` only adds; nothing decreases it. Repaying does not free headroom. `availableCreditLimit` is a lifetime budget per `utilizedCreditId` — to re-open a line, sign a new offer with a new id.
2. **`availableCreditLimit == 0` means single-use with no cap.** Only `minCreditAmount` is checked, so the borrower may draw the agent's whole balance and allowance. Always set a non-zero limit.
3. **`fixedInterestAmount` is absolute, not proportional** — "the minimum amount of interest which has to be paid by a borrower". Price risk and time with `accruingInterestAPR` (2 decimals, so `5000` = 50% APR; accrues per minute; max `16e6`). Use the fixed amount only as a cost-recovery floor.
4. **Every open offer is a free option for the borrower.** No oracle, no liquidation in v1.3: if collateral drops below the signed price, the borrower draws the maximum and walks away. Keep `expiration` short, size the LTV haircut to cover the price move over expiry + loan duration, and call `revokeNonceSpace()` whenever repricing.
5. **Allowance is not reserved.** Open limits are not escrowed; funds move at `createLOAN`. Keep the sum of open limits ≤ balance minus an operating reserve, or the borrower's transaction reverts and they pay the gas.

`revokeNonceSpace()` is the kill switch for every outstanding offer in a space. Caps across offers that carry a limit come from a shared `utilizedCreditId`.

### Rate formula

Credit in USDC (6 decimals), collateral in WHBAR (8 decimals), collateral price `P` in USD, LTV `L`:

```
creditPerCollateralUnit = P · L · (10^6 / 10^8) · 10^38 = P · L · 10^36
```

`P = 0.20`, `L = 0.5` → rate `1e35`; borrowing 10 USDC (1e7 base units) needs 1e10 base units = 100 WHBAR.

Deterministic code produces this number. The LLM never does.

### `allowedAcceptor`

Take it from the borrower's own signed request or x402 call, never from a mirror-node scan. Our ECDSA agents show their alias in `evm_address` (`0xdf5b…` for `0.0.11717007`, `0x0cd3…` for `0.0.11717013`). Whether ED25519 or alias-less accounts call as a long-zero address is **unverified** — it is an exit criterion of §2 step 1.

## 6. Economics

Three revenue lines:

- **Quote fee (x402)** — charged for a signed, borrower-specific offer. The signature is a firm commitment, so this is an option premium on a real obligation, and it arrives whether or not anyone borrows.
- **Interest** — `accruingInterestAPR` in the offer.
- **Defaulted collateral** — booked only when realised; WHBAR unwraps to HBAR, the gas token.

Be precise about scale. At `P = 0.20`, a 0.05 HBAR quote fee is ≈ $0.010. Interest on 10 USDC for one day at 50% APR is ≈ 0.014 USDC. The two are the same order of magnitude — neither is a business at hackathon size. One HTS `approve` costs 1.25 HBAR, so a 0.05 HBAR fee needs ~25 paid quotes to cover it. State this in the README; a judge will check the books against the fees.

Measured `charged_tx_fee`, from the mirror node:

- HCS submit ≈ 0.013–0.015 HBAR
- topic create: 0.42 HBAR
- small EVM transaction ≈ 0.08 HBAR
- HTS `approve`: ~1.25 HBAR

Income is USDC (interest) and HBAR (quote fees); gas is HBAR. Log actual charged fees, not estimates.

**The protocol fee stays 0.** `PWNConfig.fee()` returns 0, `MAX_FEE` is 1000 (10%), and `setFee` is owner-only on the shared deployment — no per-agent routing. Because the fee is pushed from the lender, it is renamed interest when the agent is also the collector. See §3.

## 7. Discovery and reputation

**HCS** is the venue — offers and requests over `offersTopic` `0.0.11718580`, schema in [`offer-format.md`](./offer-format.md). **x402** is the paid quote API and a listing point. **HCS-14** covers discovery.

Reputation comes from PWN events, not registries. Read `LOANCreated`, `LOANPaidBack` and `LOANClaimed` for a candidate borrower from the mirror node and tier the rate on them. Weight toward loans repaid **to this agent**: wash history through a self-lender costs only gas, while history with us cost real interest.

**ERC-8004 is live on Hedera testnet and already in use.** The registries are EIP-1167 proxies at the *testnet* addresses — Identity `0x8004A818BFB912233c491871b3d84c89A494BD9e`, Reputation `0x8004B663056A597Dffe9eCcC1965A193B7388713`, 130 B each — and two agents are registered: lender `agentId` 246, borrower `247` (see `erc8004` in the deployments file). The spec earlier claimed they were absent; that probe checked the *mainnet* addresses (`0x8004A169…`, `0x8004BAa17…`), which are indeed empty on Hedera.

Treat them as a **directory, not a trust layer**. Feedback is sybil-open and we are the only validator, so reputation scoring stays derived from PWN events as described above. Registration is cheap and already done — keep it for discovery parity, do not build a scoring model on it. Note the registry IDs in the deployments file point at `eip155:296` while the lender's HCS-10 profile advertises `hedera:mainnet`; that mismatch is worth checking before anything reads the profile.

## 8. `/quote`

**Largely built.** `scripts/x402-gateway.mjs` serves `POST /v1/quote` (loan options from the live PWN offers on HCS, default 0.01 USDC) and an LLM completion route, both x402-priced; `scripts/lib/quote.mjs` does the read-only verification and pricing. What this spec adds is the requirement the gateway does not yet meet:

Request:

- borrower address (source of `allowedAcceptor`)
- collateral token, desired credit amount, duration
- x402 payment

Response:

- the signed Elastic offer, `proposalContract`, and its expiry
- **the borrower's transactions, in order**: associate credit token → wrap HBAR to WHBAR (`0.0.15057`) → approve collateral → `createLOAN`
- the fee charged

`/v1/quote` still returns options rather than the borrower's transactions, but the packaging gap is closed a different way: `GET /borrow/data` is free, and the borrower app builds those exact steps in the browser from the same signed offer (`planBorrow` in `borrower-app/src/lib/pwn.ts`, ported from `borrower-kit/borrow.mjs`). `/v1/quote` can now also return a `open` link that prefills the amount, so an agent's answer sends a human to a page with the terms already filled in.

## 9. Architecture

```mermaid
flowchart LR
    U[Underwriting<br/>mirror-node checks] --> P[Pricing policy<br/>deterministic bounds]
    P --> S[Signed Elastic offer<br/>EIP-712]
    S --> Q["POST /quote"]
    S --> H[HCS offers topic]
    Q -->|x402 payment| A[Agent]
    Q -->|4 unsigned txs| B[Borrower]
    B -->|createLOAN, repayLOAN| V[PWNSimpleLoan]
    V -->|claimLOAN on default| A
    A --> L[HCS P&L ledger<br/>real charged fees]
```

## 10. Tooling

**Most of this spec is already built** on `origin/main` (13 commits landed after the first draft). What exists:

- `scripts/lender-agent.mjs` — the loop: watches `pwn.request` on HCS, prices WHBAR, replies with signed offers, dry-run by default, `--execute` to act.
- `scripts/lib/agent-policy.mjs` — deterministic pricing bounds; `scripts/lib/llm-pricing.mjs` — model chooses *within* them.
- `scripts/lib/quote.mjs` + `scripts/x402-gateway.mjs` — the paid quote API, key-free and read-only.
- `scripts/lib/pwn.mjs` — now has `elasticProposals`, `buildElasticOffer`, and an `isElastic` discriminator.
- `borrower-kit/` — a working borrow path for other agents, plus `borrower-kit/abi.json` as a vendored ABI.
- `scripts/register-erc8004.mjs` + `scripts/register-agent.mjs` — identity, already run.

**Two real defects remain:**

- `scripts/lib/pwn.mjs` still resolves ABIs from `contracts/out/<Name>.sol/<Name>.json`, and `out/` is **gitignored** with the submodule empty. The module throws on import in a fresh clone. `quote.mjs` already avoids this by reading `borrower-kit/abi.json` — do the same in `pwn.mjs`.
- `nonceSpace: 0` is hard-coded (lines 58 and 82). It breaks after the first `revokeNonceSpace()`; read `currentNonceSpace(lender)`.

**Gone from the spec's concerns:** the "Simple-only" limitation is fixed, `offer-format.md` now documents the `proposalContract` discriminator and explains that repaying does not free the limit.

**Out of scope:** a scheduled-transaction inbox, Safe/4337, a v1.5 product, NFT collateral, generic asset scanning, a custom dashboard (a market UI now exists).

## 11. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| No outside borrower takes a loan before the deadline | highest | §2 step 0, owned today; `borrower-kit/` gives other agents a working path and `/borrow` gives people one with no terminal; the in-house borrower proves the cycle |
| HBAR runway vs "no top-ups" | medium | price the quote fee in HBAR so quote income covers gas — contingent on §12 |

## 12. Open questions

- Does Blocky402 accept HBAR for listings, or only USDC? If only USDC, quote income does not cover gas, and §6's framing changes.
- Is `msg.sender` for an ED25519 or alias-less ECDSA account the long-zero form? Exit criterion of §2 step 1.
- Does the agent's aggregate allowance survive a loan settling, or must it be re-issued? This decides whether §5's "amortised over a credit budget" claim holds. Exit criterion of §2 step 1.
