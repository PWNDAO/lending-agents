# PWN Protocol — capability summary

Research date: 2026-12-03. Sources: [dev-docs.pwn.xyz](https://dev-docs.pwn.xyz/) (narrative docs, describes **v1.3/v1.4**) and [`PWNDAO/pwn_protocol`](https://github.com/PWNDAO/pwn_protocol) at branch **`v1.5`** (source of truth for the rewrite).

**Version caveat, read this first.** The published docs site still documents the *Simple Loan* architecture (`PWNSimpleLoan`, proposal contracts, `Terms`). The `v1.5` branch replaces the core with `PWNLoan` + **products/hooks/modules**. v1.5 is **only partially deployed** — on Ethereum mainnet only the `installments` product has an address; `stable`, `fixed`, and both Uniswap v3 products are empty strings in `deployments/protocol/v1.5.json`. No public audit covers v1.5 (the audits table stops at v1.3, Ackee 2024-12-20) and no `v1.5` git tag exists — only the branch.

---

## 1. What the protocol is

Peer-to-peer, fixed-term, non-liquidating lending with **arbitrary collateral** (ERC-20, ERC-721, ERC-1155, CryptoKitties) via the `MultiToken` library. Loans are bilateral signed agreements; there is no money market, no oracle-driven price liquidation on the v1.3 core path (v1.5 adds LTV-based liquidation as an opt-in product behaviour).

- Licence GPL-3.0. Solidity 0.8.16.
- Deployed chains (per README): Ethereum, Optimism, BSC, Gnosis, Unichain, Polygon, Sonic, World Chain, Base, Arbitrum, Celo, Ink, Linea, Sepolia.
- Core addresses are **identical across chains** (CREATE2 via `PWNDeployer`); only the Chainlink-parameterised contracts differ.

---

## 2. Shared invariants (both versions)

| Component | Role |
|---|---|
| `PWNHub` | Access-control registry: `mapping(address => mapping(bytes32 => bool)) tags`. Tags in v1.5: `ACTIVE_LOAN`, `LOAN_PROPOSAL`, `NONCE_MANAGER`. Contracts check `hub.hasTag(caller, tag)` and revert otherwise. |
| `PWNConfig` | Transparent-upgradeable proxy holding fee (bps, **hard-capped at 10%**), fee collector, pool adapters (v1.3), state-fingerprint computers, loan metadata URI. |
| `PWNLOAN` | ERC-721, one token per loan, minted to the lender, burned on final settle. Implements ERC-165 and **ERC-5646** (`getStateFingerprint`) so a loan token's mutable state is identifiable without knowing the implementation. |
| `PWNRevokedNonce` | Nonce/`nonceSpace` registry. Bumping `nonceSpace` invalidates every outstanding signed proposal from that signer in one transaction. Proposals are EIP-712 typed structs. |
| `PWNUtilizedCredit` | Tracks credit consumed against `availableCreditLimit` per `utilizedCreditId` — this is what turns a one-shot proposal into a reusable credit line. |
| `MultiToken` | Unitype asset struct wrapping ERC-20/721/1155 transfers, approvals, `permit` (EIP-2612 incl. EIP-2098 compact sigs), balance checks. |

Security posture: PWNDAO owns two timelocks (protocol + admin, currently **0-day delay**). Worst-case governance capture can only pause *new* loan creation; running loans and escrowed assets are unaffected. `PWNConfig` is the only upgradeable contract.

---

## 3. v1.3/v1.4 architecture (what the docs describe)

**`PWNSimpleLoan`** acts as the vault. Borrowers post collateral, lenders lend ERC-20, borrower repays principal + interest before maturity or defaults; lender then claims collateral.

Functions: `createLOAN(ProposalSpec, LenderSpec, CallerSpec, extra)`, `repayLOAN(loanId, permitData)`, `claimLOAN(loanId)`, `extendLOAN(ExtensionProposal, signature, permitData)`, `makeExtensionProposal`.

- Loan status: `0` nonexistent, `2` running, `3` repaid, plus expired-by-timestamp handling.
- Min duration 10 minutes. Extension: max **90 days per extension**, unlimited count (so effectively unbounded maturity), requires the counterparty's signature, optional ERC-20 compensation to the lender.
- Interest: fixed amount and/or accruing APR in `Terms`.

**Proposal types** (all EIP-712, shareable across loan types):

| Proposal | Distinguishing feature |
|---|---|
| Simple | Exact collateral + exact credit amount. |
| List | Proposer lists many acceptable collateral IDs; acceptor picks one (Merkle-style list). |
| Elastic | Not tied to amounts: `creditPerCollateralUnit` (38 decimals) derives collateral at acceptance; `minCreditAmount` bounds it. |
| Elastic Chainlink | Elastic + on-chain Chainlink price check, multi-hop denomination routing (max 4 intermediary denominations), per-feed invert flags. |
| Dutch auction | Interest/collateral terms decay over time until accepted. |

**Accepted-proposal checks** (`_acceptProposal`): caller is the loan contract, loan contract holds `ACTIVE_LOAN`, proposer ≠ acceptor, signature valid *or* proposal marked on-chain, not expired, nonce usable, `acceptorController` returns the right interface id, state fingerprint matches when requested, then either the nonce is revoked (one-shot, `availableCreditLimit == 0`) or utilized credit is booked.

**Acceptor controllers** — pluggable counterparty eligibility: `checkAcceptor(acceptor, proposerData, acceptorData)` must return `0x75327ccb`. Used for World ID verification, OFAC/sanctions screening, allow-lists.

**PWN Safe** — tokenises *Asset Transfer Rights*: a Gnosis Safe module + guard lets a Safe mint an ATR token representing the right to transfer an asset later. The ATR, not the asset, becomes the PWN collateral, so the asset stays productive (staked, in a vault, in a DAO treasury) while it secures a loan. Separate audit (Extropy, 2023).

**PWN DAO** — Aragon OSx. Dual governance: Optimistic (appointed Stewards, multisig, whitelisted actions, auto-execute unless ≥10% of voting power vetoes) and Token (stake `$PWN`, 20% quorum, 60% approval). Tokens: `$PWN`, `stPWN` (NFT receipt, non-transferable), `vePWN` (voting power by stake duration, non-transferable). Epochs are 4 weeks; voting power changes land at the next epoch boundary.

---

## 4. v1.5 — the rewrite

Core is now **one `PWNLoan` contract** (version string `"1.5"`) with behaviour injected per loan. `LoanTerms` shrank to: `isProposerLender`, `proposerSpecHash`, `collateral`, `creditAddress`, `principal`.

### 4.1 Products = 4 modules

`IPWNProduct` is the composition of four interfaces; a product is one immutable contract implementing all four, and it *is* the proposal contract (no separate proposal contracts).

| Module | Function | Contract |
|---|---|---|
| Proposal | `acceptProposal(loanId, acceptor, proposer, proposalData) → LoanTerms`; `hashProposalTypedData`; `nameAndVersion` | — |
| Interest | `interest(loanContract, loanId) → uint256` (since `lastUpdateTimestamp`) | — |
| Default | `isDefaulted(loanContract, loanId) → bool` | — |
| Liquidation | `liquidate(loanId, liquidator, borrower, debt, creditAddress, collateral, data) → uint256 liquidationAmount` | — |

All four are **MUST NOT revert**: a revert is interpreted as zero interest / not defaulted. Liquidation may return more or less than debt, so a bad liquidation module directly socialises loss onto the lender — the interface docs call this out as the critical security surface.

### 4.2 Hooks = per-party lifecycle callbacks

| Hook | Called | Return sentinel |
|---|---|---|
| `IPWNLenderCreateHook.onLoanCreated` | Before funds move; lets the lender pull principal from Aave/Compound/ERC-4626 on demand | `keccak256("PWNLenderCreateHook.onLoanCreated")` |
| `IPWNBorrowerCreateHook.onLoanCreated` | After credit reaches borrower, before collateral is pulled — enables "buy the collateral with the borrowed money" | `keccak256("PWNBorrowerCreateHook.onLoanCreated")` |
| `IPWNLenderRepaymentHook.onLoanRepaid` | On repayment; default is a direct transfer (`PWNDirectLenderRepaymentHook`) | `keccak256("PWNLenderRepaymentHook.onLoanRepaid")` |
| `IPWNBorrowerCollateralRepaymentHook.onLoanRepaid` | Borrower repays **using the collateral**; collateral is pushed to the hook, which must leave the full repayment approved | `keccak256("PWNBorrowerCollateralRepaymentHook.onLoanRepaid")` |

Shipped periphery hooks: `PWN4626VaultLenderHook`, `PWNAaveLenderHook` (min health factor 1.2e18 after withdrawal), `PWNCompoundLenderHook` (owner-managed pool allow-list), `PWNDirectLenderRepaymentHook`, `PWNRefinanceBorrowerCreateHook` (atomically repay an old loan from the new one).

Hook failures at repayment are caught: the repayment is parked in `unclaimedRepayment` and the lender can `claimRepayment` later, so a broken hook cannot block a borrower from repaying.

### 4.3 `PWNLoan` public surface

`create(ProposalSpec, LenderSpec, BorrowerSpec, extra)`, `repay(loanId, repaymentAmount)` (`0` = full), `repayWithCollateral(loanId, borrowerHook, data)`, `claimRepayment(loanId)`, `liquidate(loanId, liquidationData)`, `updateLenderRepaymentHook`, `getLOAN`, `getLOANStatus` (`DEAD=0, RUNNING=2, REPAID=3, DEFAULTED=4`), `getLOANDebt`, `getStateFingerprint`, `isValidAsset`.

Flow in `create`: mint LOAN → lock loan context (reentrancy) → verify proposal signature / Merkle multiproposal → `product.acceptProposal` → derive lender/borrower from `isProposerLender` → verify proposer spec hash → validate assets → reject `DefaultedOnCreation` → `_settleNewLoan` (lender create hook → fee split → credit to borrower → borrower create hook → collateral pulled last).

Repayment is **partial-capable**: interest is paid first, then principal, and the loan only settles collateral when principal hits zero. This is a v1.5 addition (docs-era versions are all-or-nothing).

**Multiproposals**: one signature over a Merkle root can authorise many proposals; `proposalInclusionProof` selects one. `makeProposalAcceptable` / `makeProposalUnacceptable` / `makeMultiproposalAcceptable` register intent on-chain instead of signing.

### 4.4 v1.5 products

| Product | Default | Interest | Liquidation | Status |
|---|---|---|---|---|
| `PWNStableProduct` | Debt limit from Chainlink LTV, optionally World-ID-gated variant | Accruing APR | LTV-triggered | code present, address `""` |
| `PWNFixedProduct` | Duration, with `liquidationLoanToValue` | Fixed APR | LTV-triggered | code present, address `""` |
| `PWNInstallmentsProduct` | Linearly decreasing debt limit from `postponement` + `debtLimitTangent` (8 decimals); LTV + APR at 4 decimals | Accruing APR | LTV-triggered | deployed address in `v1.5.json`: mainnet `0xE24D470DfDA38Ace1E154f55997DF34859892970`, Sepolia `0x68669e7ec29070e3dfa684cb4893282Cd4C9E608` |
| `PWNUniswapV3IndividualProduct` | LP position as collateral; `token0Denominator` chooses the price direction | Accruing APR | LTV-triggered | code present, address `""` |
| `PWNUniswapV3SetProduct` | LP positions from a whole set/collection | Accruing APR | LTV-triggered | code present, address `""` |

`allowedAcceptor` was added to every proposal struct (commit `7010eed4`) on top of `acceptorController` — a cheap single-address gate.

### 4.5 v1.5 crowdsource lending

`PWNCrowdsourceLenderVault` — an ERC-4626 vault that pools lender assets into one PWN loan, with three stages:

```mermaid
stateDiagram-v2
    POOLING --> RUNNING: loan funded
    RUNNING --> ENDING: loan repaid or defaulted
    ENDING --> [*]: redeem
```

- `POOLING`: free deposit/withdraw, assets auto-supplied to Aave for yield while waiting.
- `RUNNING`: deposits closed; repayments auto-claimed on withdrawal.
- `ENDING`: redeem only; claims the remaining loan amount or the defaulted collateral.

Collateral is withdrawable in kind (`withdrawCollateral`, `totalCollateralAssets`, preview functions). `v1.5-withdraw-restriction` (2026-01) caps withdrawal at the lender's proportional share and separates repayment claims from share ownership — i.e. later work is still hardening the crowdsource vault, which is another reason to treat v1.5 as pre-production.

---

## 5. Deployments

**v1.3 core (addresses in the repo README, documented on the docs site):**

| Contract | Address (same on all chains) |
|---|---|
| Config | `0xd52a2898d61636bB3eEF0d145f05352FF543bdCC` |
| Hub | `0x37807A2F031b3B44081F4b21500E5D70EbaDAdd5` |
| LOAN token | `0x4440C069272cC34b80C7B11bEE657D0349Ba9C23` |
| Revoked Nonce | `0x972204fF33348ee6889B2d0A3967dB67d7b08e4c` |
| Utilized Credit | `0x8E6F44DEa3c11d69C63655BDEcbA25Fa986BCE9D` |
| Simple Loan | `0x719A69d0dc67bd3Aa7648D4694081B3c87952797` |
| Simple / List / Elastic / Dutch proposals | `0xe624E7D3…84D9`, `0x7160Ec33…1eDd`, `0xeC6390D4…0626`, `0x1b1394F4…1369` |

**v1.5 (partial):** `loan` = `0xc58791ec351349a82036aE712976109C10e34217` on both chain 1 and 11155111; `crowdsourceLenderVault` = `0x77A63952572Dd0EAa7Fd21a3fDeaa80b4071A5e8` (mainnet) / `0x2474d856d1463435932866de8118CC40Ed3c01d8` (Sepolia); `installments` as above. Also set on both chains: `config` `0xd52a2898d61636bB3eEF0d145f05352FF543bdCC`, `configSingleton` `0x1f5febF0efA3aD487508b6Cc7f39a0a54DE9De72`, `hub` `0x37807A2F031b3B44081F4b21500E5D70EbaDAdd5`, `loanToken` `0x4440C069272cC34b80C7B11bEE657D0349Ba9C23`, `revokedNonce` `0x972204fF33348ee6889B2d0A3967dB67d7b08e4c`, `utilizedCredit` `0x8E6F44DEa3c11d69C63655BDEcbA25Fa986BCE9D`, `categoryRegistry` `0xbB2168d5546A94AE2DA9254e63D88F7f137B2534`, `chainlinkFeedRegistry` `0x8D5e90706E52a52853dA9A14fA1c63889a412851`. Still empty in `v1.5.json`: products `stable`, `fixed`, `uniswapV3Individual`, `uniswapV3Set`, and every `hooks` entry (`compoundLender`, `directLenderRepayment`, `refinanceBorrowerCreate`, `vaultLender`, `aaveLender`) — so `installments` is the only live product and no hook is deployed.

---

## 6. Integration notes

- Everything is EIP-712. For v1.5 the typehash includes `loanContract` and `allowedAcceptor` — sign against the exact product contract you intend to use, not a generic PWN domain.
- Approvals go to the **loan contract** (it is the vault). ERC-20 permit is supported and packed as `deadline (32) ‖ sig (65 or 64)`.
- `repay(loanId, 0)` means "full debt" — don't pass 0 expecting "nothing".
- Only the borrower may `repayWithCollateral`; anyone may `repay`.
- `liquidationAmount` is not bounded by debt. Consumers must not assume `liquidationAmount == debt`.
- For reusable credit lines you need `availableCreditLimit > 0` plus a `utilizedCreditId`; otherwise each proposal is single-use and its nonce is revoked on acceptance.
- Fees are deducted from principal at origination (`_calculateFeeAmount`), capped at 10%.
- No front-end is required: the docs recommend `cast` against the deployed addresses.

## 7. Open questions worth resolving before building

1. Which version are you targeting? The docs describe v1.3; v1.5 is branch-only with one live product and no audit.
2. Is the target the core protocol, PWN Safe (ATR collateral), or the crowdsource vault? They have very different integration surfaces.
3. v1.5 has no `v1.5` tag and `master`/`bordel` differ from it — pin a commit SHA if you depend on it.

---

## Sources

All facts above were read from these locations on 2026-12-03; nothing is inferred from memory.

**Docs site (`dev-docs.pwn.xyz`)** — describes v1.3/v1.4 only:

- `/` — landing page, link map
- `/smart-contracts/core/introduction` — modular design, Hub/Config, LOAN token, security guarantees
- `/smart-contracts/core/deep-dive` — tags, vault `_pull`/`_push`/`_pushFrom`, SimpleLoan, proposals, nonces, timelocks
- `/smart-contracts/core/smart-contract-reference/loan-types/simple-loan` — `createLOAN`/`repayLOAN`/`claimLOAN`/`extendLOAN`, 90-day extension cap, 10-minute minimum
- `/smart-contracts/core/smart-contract-reference/proposals/simple-loan-proposal/` — `_acceptProposal`, acceptor controller, utilized credit, state fingerprint
- `/smart-contracts/core/smart-contract-reference/proposals/simple-loan-proposal/elastic-proposal` — `creditPerCollateralUnit`, `minCreditAmount`
- `/smart-contracts/core/smart-contract-reference/peripheral-contracts/acceptor-controller/` — `0x75327ccb` interface id
- `/smart-contracts/libraries/multitoken` — asset struct, permit encoding (97/96 bytes)
- `/smart-contracts/pwn-dao/` — Aragon OSx, 10% veto, 20% quorum, 60% approval, 4-week epochs
- `/smart-contracts/tools/pwn-safe/` — ATR tokenisation
- `/audits` — audit table, latest protocol audit v1.3 Ackee 2024-12-20

**Repository `github.com/PWNDAO/pwn_protocol`**

- `master:README.md` — v1.3 address table, 14 deployed chains, Elastic Chainlink per-chain addresses
- `v1.5:README.md` — same table (not updated for the rewrite)
- `v1.5:src/core/loan/PWNLoan.sol` — `VERSION = "1.5"`, `ProposalSpec`/`LenderSpec`/`BorrowerSpec`, `create`, `repay`, `repayWithCollateral`, `claimRepayment`, `liquidate`, `getLOANStatus`, `getLOANDebt`, `_settleNewLoan` ordering
- `v1.5:src/core/loan/LoanTerms.sol`, `LOANStatus.sol`, `PWNVault.sol`, `PWNProposalManager.sol` (multiproposal Merkle)
- `v1.5:src/core/product/IPWNProduct.sol` + `src/core/loan/module/IPWN{Default,Interest,Liquidation,Proposal}Module.sol`
- `v1.5:src/core/loan/hook/IPWN{LenderCreate,BorrowerCreate,LenderRepayment,BorrowerCollateralRepayment}Hook.sol` — return sentinels
- `v1.5:src/core/hub/PWNHubTags.sol` — `ACTIVE_LOAN`, `LOAN_PROPOSAL`, `NONCE_MANAGER`
- `v1.5:src/core/config/PWNConfig.sol` — `setFee`, metadata URI, fingerprint computers
- `v1.5:src/periphery/auxiliary/PWNUtilizedCredit.sol`
- `v1.5:src/periphery/product/{PWNStableProduct,PWNFixedProduct,PWNInstallmentsProduct,PWNUniswapV3IndividualProduct}.sol` — `PROPOSAL_TYPEHASH` field lists, `MIN_DURATION`, `allowedAcceptor`
- `v1.5:src/periphery/hook/lender/{PWN4626VaultLenderHook,PWNAaveLenderHook,PWNCompoundLenderHook,PWNDirectLenderRepaymentHook}.sol`, `src/periphery/hook/borrower/PWNRefinanceBorrowerCreateHook.sol`
- `v1.5:src/periphery/crowdsource/PWNCrowdsourceLenderVault.sol` — POOLING/RUNNING/ENDING stages
- `v1.5:deployments/protocol/v1.5.json` — the empty-vs-filled address split for chains `1` and `11155111`

**GitHub API** — branch list (`v1.5`, `v1.5-updates`, `v1.5-withdraw-restriction`, `v1.5-world`, `v1.5-deployment-changes`, `bordel`, `master`), tags (`v1.0`–`v1.3`, no v1.5), `compare/master...v1.5`, and commit titles for `v1.5-withdraw-restriction` / `v1.5-updates` / `v1.5-world` used for the branch-in-progress notes.
