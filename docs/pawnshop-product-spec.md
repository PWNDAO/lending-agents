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

One list, with owners. Outreach starts now because it is the highest risk (§8), not after the code.

| # | Task | Owner | Done when |
|---|---|---|---|
| 0 | **Reach out to named teams** about borrowing | *unassigned — pick today* | one outside team has a funded account and has read `/quote`'s output |
| 1 | **One Elastic loan end-to-end**, USDC/WHBAR, agent → agent | *unassigned* | loan created and repaid between `0.0.11717007` and `0.0.11717013`; tx IDs in README. Also answers §10's two open questions |
| 2 | **Elastic helpers** + vendored ABIs | *unassigned* (Simon's PWN skill task is v1.5-targeted and effectively unowned this weekend) | `scripts/lib/pwn.mjs` builds, signs and verifies an Elastic offer without reading `contracts/out` |
| 3 | **`POST /quote`** (§5) | *unassigned* | returns a signed offer plus borrower transactions for a request |
| 4 | **Pricing policy + HCS ledger** | *unassigned* | policy bounds the rate; ledger rows carry real `charged_tx_fee` |
| 5 | **Loan loop** (`claimLOAN` past `defaultTimestamp`) | *unassigned* | claims a deliberately defaulted loan |
| 6 | **Borrower transaction bytes / hosted accept page** | **Skas** — same problem as his `hedera-tx-proposal.md` work (`RETURN_BYTES`, calldata signed in the wallet) | a borrower with no PWN knowledge can accept |
| 7 | **In-house borrower agent** (demo, non-revenue) | *unassigned* | full cycle runs unattended |
| 8 | **`README.md`** — still unassigned in the plan | *unassigned* | publishes unit economics, not headline profit |
| 9 | **Demo video** (< 5 min) | *unassigned* | recorded |

## 3. Changes to `plan.html`

The spec overrides these plan items. Do not build them.

| Plan item | Status | Why |
|---|---|---|
| "Fee collector = the agent; turn on the fee in PWN config" | **dropped** | fee applies to every lender on the shared deployment and is paid by the lender, so it is not income (§6) |
| Collateral "HBAR/HBARX" | **kept, narrowed** | WHBAR only; native HBAR must be wrapped first |
| "Multisig / account abstraction" (Skas, in progress) | **deferred** | on-chain caps already guard the demo; the research is in `hedera-tx-proposal.md` |
| "Identity and discovery: ENS, ERC-8004 / HCS-14" | **narrowed to HCS-14 + x402** | ERC-8004 out of scope (§7) |
| Dashboard | **dropped** | HashScan plus a static page over HCS is enough |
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

ERC-8004 is out of scope: Draft standard, registries not deployed on Hedera (empty bytecode at `0x8004A169…` and `0x8004BAa17…` on both networks), sybil-open feedback, and we would be the only validator. At most, serve an ERC-8004-shaped registration JSON from the x402 server, labelled as Draft and not deployed on Hedera.

## 8. `/quote`

The main deliverable. Request:

- borrower address (source of `allowedAcceptor`)
- collateral token, desired credit amount, duration
- x402 payment

Response:

- the signed Elastic offer, `proposalContract`, and its expiry
- **the borrower's transactions, in order**: associate credit token → wrap HBAR to WHBAR (`0.0.15057`) → approve collateral → `createLOAN`
- the fee charged

"Accept in one call" is the goal but it is four transactions, and the borrower must not need PWN knowledge to send them. This is the single biggest demo risk (§9) and the reason to fix the interface early: the outreach, the in-house borrower and Skas's accept page all depend on this shape.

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

**Reuse:** `scripts/lib/hcs.mjs` (`publish`, `readTopic`, chunk joining), `scripts/lib/pwn.mjs`'s `send`, token and signature helpers, and the request → offer-reply flow in `scripts/offers.mjs`.

**Fix before reuse**, verified in this checkout:

- `pwn.mjs` loads ABIs from `contracts/out/<Name>.sol/<Name>.json`; `contracts/out` does not exist (the `pwn_protocol` submodule is empty), so it throws on import. Vendor human-readable ABI fragments.
- `nonceSpace: 0` is hard-coded (line 50); it breaks after the first `revokeNonceSpace()`. Read `currentNonceSpace(lender)`.
- The library is **Simple-only**: `proposals` is bound to `simpleProposal` (line 24), `verifyOffer` rejects other proposal contracts, `acceptOffer` approves `p.collateralAmount` — a field Elastic does not have.
- `offers.mjs` overwrites the allowance per offer, so older offers silently become unfillable, and each overwrite costs ~1.25 HBAR.

**Out of scope:** ERC-8004 registries, a scheduled-transaction inbox, Safe/4337, a v1.5 product, NFT collateral, generic asset scanning, a custom dashboard.

## 11. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| No outside borrower takes a loan before the deadline | highest | §2 step 0, owned today; `/quote` returns ready-to-send transactions; the in-house borrower proves the cycle |
| The Elastic path has never run on Hedera — both real loans used `simpleProposal` | high | §2 step 1, before any agent logic |
| HBAR runway vs "no top-ups" | medium | price the quote fee in HBAR so quote income covers gas — contingent on §12 |

## 12. Open questions

- Does Blocky402 accept HBAR for listings, or only USDC? If only USDC, quote income does not cover gas, and §6's framing changes.
- Is `msg.sender` for an ED25519 or alias-less ECDSA account the long-zero form? Exit criterion of §2 step 1.
- Does the agent's aggregate allowance survive a loan settling, or must it be re-issued? This decides whether §5's "amortised over a credit budget" claim holds. Exit criterion of §2 step 1.
