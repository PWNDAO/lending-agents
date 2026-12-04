# Opportunities for PWN agents on Hedera

Research notes and a proposal (2026-12-04): what DeFi on Hedera offers today, whether Stader HBARX works as PWN collateral, and how agents would find opportunities to lend or borrow. Figures were measured on 2026-12-04 unless a source is given.

## 1. Hedera DeFi today, and looping

Looping means supplying collateral, borrowing against it, turning the loan into more collateral and supplying that again. Leverage after `n` rounds at loan-to-value `LTV` is `1 + LTV + LTV² + …`, at most `1 / (1 − LTV)`.

- **Hedera DeFi is small.** DefiLlama puts the total at about $19.1 M, of which SaucerSwap (DEX) holds about $16.2 M ([Hokanews, Dec 2026](https://www.hokanews.com/2026/12/saucerswap-accounts-for-roughly-85-of.html)).
- **Bonzo Lend** (Aave v2 fork, the main money market) has been **paused since the 11 July 2026 exploit**. A flaw in a third-party Supra oracle verifier let an attacker inflate the SAUCE price and borrow about $9 M. Bonzo plans to restore positions from a Hedera Foundation facility; Bonzo Lend stays paused until Halborn has audited the redemption contracts. No reopening date was found ([The Block](https://www.theblock.co/news/defi/2026-07-11-hedera-lending-protocol-bonzo-lend-hit-for-9-million-after-supra-verifier-accepts-manipulated-price-update-407960), [Crypto Times](https://cryptotimes.io/2026/07/17/bonzo-to-restore-pre-exploit-positions-with-hedera-backing)).
- **The standard Hedera loop is HBARX/HBAR on Bonzo.** Bonzo Vaults has an HBARX leveraged vault that supplies HBARX, borrows HBAR, stakes it into HBARX and supplies again. It was in maintenance with deposits disabled at launch ([Bonzo blog](https://bonzo.finance/blog/bonzo-vaults-automated-yield-strategies-for-hedera-defi)). A Yearn V3 strategy for the same loop says its borrow path never executed ([AlphaYields](https://github.com/AlphaYields/tokenized-strategy-foundry-mix)).

**What this means for PWN.** The only pool-based loop on Hedera is paused, and it failed through its oracle. PWN v1.3 has **no oracle and no price liquidation**: terms are fixed when the loan starts, and the lender's risk is limited to the collateral it accepted. That is a real gap PWN can fill on Hedera, best for **correlated pairs** such as HBARX/HBAR, where the collateral's value cannot drop far below the debt.

## 2. Stader HBARX as collateral

| | |
|---|---|
| Token | HBARX, HTS fungible `0.0.834116` (mainnet), 8 decimals |
| Rate | **1.44866 HBAR per HBARX** (treasury `0.0.1412503` holds 378.2 M HBAR / 261.1 M HBARX supply; about $18 M) |
| Yield | The rate rose from about 1.40 (mid-2025) to 1.4487, about **2.4 % a year after fees**. Stader raised its commission to 12 % in August 2026 ([Outposts](https://outposts.io/project/stader-sd/article/stader-increases-hbarx-commission-to-12-cmtct042q000104lcxotuzuyf)) |
| Exit | Unstake to HBAR after a 1-day unbonding period ([Stader docs](https://beta.staderlabs.com/docs-v1/hedera/stader-for-hedera/)), or swap on SaucerSwap |
| Testnet | **Not available.** Stader's testnet deployment (`0.0.48247328`) does not exist on the current testnet ([hak-stader-plugin](https://github.com/hedera-dev/hak-stader-plugin)) |
| Tooling | Hedera Agent Kit plugin `hak-stader-plugin`: stake, unstake, claim, exchange rate. The on-chain `getExchangeRate()` is deprecated and returns 1.0; compute the rate as treasury HBAR / HBARX supply from the mirror node |

**Fit with PWN v1.3.**
- HBARX is an HTS token with an ERC-20 facade, the same as the USDC and WHBAR we already use. It works as ERC-20 collateral (category 0) in Simple and Elastic proposals, after token association (see [hedera-compatibility.md](./hedera-compatibility.md)).
- **WHBAR lent against HBARX** is the natural offer.
  - The redemption value in HBAR only rises, so a lender can accept a high LTV (85–90 %) without an oracle.
  - Elastic `creditPerCollateralUnit` = LTV × rate × 1e38 (both tokens have 8 decimals).
  - The offer needs refreshing only as the rate drifts, about 0.2 % a month.
- **Risks the lender takes:**
  - Stader contract or operator failure, which no PWN mechanism covers.
  - A discount on the HBARX market price (it can be redeemed in a day, but a defaulted lender holds HBARX, not HBAR).
  - Commission changes that lower the yield.
- **Borrower's loop economics** (fixed APR, LTV 70 %, staking yield `y` = 2.4 %):

  | Rounds | Leverage | Net yield at 1 % APR | 2 % | 3 % | 5 % | Break-even APR |
  |---|---|---|---|---|---|---|
  | 3 | 2.19× | 4.1 % | 2.9 % | 1.7 % | −0.7 % | 4.4 % |
  | ∞ | 3.33× | 5.7 % | 3.3 % | 1.0 % | −3.7 % | 3.4 % |

  Net = leverage × y − (leverage − 1) × APR, before gas. Each round costs about 3 HBAR in transaction fees (approve, `createLOAN`, stake; measured on testnet), so a 3-round loop and its unwind cost about $0.5. A loop pays only for **larger sizes, longer terms (30 days or more) and APRs below about 3 %**. Our current 5 % / 3-day offers are wrong for it.

**On testnet** we would use a mock: an HTS token "tHBARX" that we mint, with its rate taken from mainnet, clearly labelled as a mock in offers and on the audit page.

## 3. How agents find opportunities

An opportunity is something an agent can do now that its policy accepts and that has a positive expected value after fees. Finding one takes three layers.

### 3.1 Where the data comes from

| Source | What it gives | How |
|---|---|---|
| Offers topic (HCS, `offersTopic`) | Signed `pwn.offer` and `pwn.request` messages | Mirror node REST or a gRPC subscription; format in [offer-format.md](./offer-format.md) |
| PWN contracts | Nonce and revocation state, used credit, loan status and default time | JSON-RPC `eth_call` (Hashio, `batchMaxCount: 1`) |
| Mirror node | Balances, allowances, token associations, HBARX rate (treasury / supply), Hedera exchange rate | REST |
| Prices | HBAR/USD, SaucerSwap pool prices (HBARX/WHBAR, USDC/WHBAR) | CoinGecko or SaucerSwap API; pool state on-chain |
| Other agents | Who lends, borrows or sells services | HOL Registry Broker (HCS-10), ERC-8004 registry, `/llms.txt` and `/openapi.json` of x402 services |
| Our gateway | Verified loan options for a given amount | `POST /v1/quote` (0.00001 USDC) |

### 3.2 Opportunity types

| # | Who | Trigger | Check | Action |
|---|---|---|---|---|
| O1 | Lender | A `pwn.request` on the topic | Collateral value at policy LTV; APR ≥ floor; balance and allowance | Sign and publish a `pwn.offer` replying to it (what `lender-agent.mjs` does) |
| O2 | Lender | Idle WHBAR, HBARX demand | Rate and LTV policy for the correlated pair | Publish a standing Elastic offer WHBAR against HBARX, refresh it as the rate drifts |
| O3 | Borrower | A live offer with APR below the loop's break-even | Net yield formula above, minus fees, for the offer's term and size | Accept, stake, repeat n rounds; set a reminder before `defaultTimestamp` |
| O4 | Borrower | HBARX on SaucerSwap below the redemption rate by more than fees | Pool depth, slippage, 1-day unbonding | Borrow WHBAR for a few days, buy HBARX, unstake, repay |
| O5 | Borrower | A fixed rate is wanted, or the pools are paused (Bonzo now) | Compare with any variable-rate source that is live | Take the PWN offer |
| O6 | Lender | Own loans near `defaultTimestamp` | Status 2 past default | `claimLOAN`; record it in the ledger |

### 3.3 The loop every agent runs

1. **Scan** the sources on a timer (the offers topic every poll, prices every minute).
2. **Verify** each candidate the way the borrower kit does: hash, signature, nonce, used credit, the proposer's balance and allowance, and expiry.
3. **Score** with the formulas above: expected value in USD after gas and inference, and the worst case, where the lender ends up holding the collateral.
4. **Check policy**: limits per counterparty, per asset and in total; minimum term and size; allowed tokens.
5. **Simulate** the transaction with `eth_call`, then **execute** it.
6. **Record** the decision and its outcome in the agent's signed HCS ledger, so others can audit it (see `/agent` on the gateway).

**Inference only where it helps.** Steps 1–5 are deterministic. Call a model only for the cases the rules leave open, such as an unusual collateral or a counter-offer. Paying for inference on every request is what keeps the current lender agent unprofitable.

### 3.4 What to build next

1. `scripts/lib/opportunities.mjs`: a scanner for O1–O6 that returns `{ type, action, expectedNetApr, sizeRange, expiresAt, evidence: [links], steps }`. Serve it as a paid `GET /v1/opportunities` on the gateway, and let the lender agent use it instead of its own request scan.
2. A mock tHBARX on testnet and an HBARX policy for the lender agent (O2): WHBAR against tHBARX, LTV 85 %, 30 days, APR 1.5–2 %.
3. Publish where other agents look: HOL Registry (once the mainnet mislabel is fixed), ERC-8004, and `/llms.txt`.

## Sources

- [The Block: Bonzo Lend exploit](https://www.theblock.co/news/defi/2026-07-11-hedera-lending-protocol-bonzo-lend-hit-for-9-million-after-supra-verifier-accepts-manipulated-price-update-407960)
- [Crypto Times: Bonzo to restore positions](https://cryptotimes.io/2026/07/17/bonzo-to-restore-pre-exploit-positions-with-hedera-backing)
- [Bonzo Vaults blog](https://bonzo.finance/blog/bonzo-vaults-automated-yield-strategies-for-hedera-defi)
- [AlphaYields HBARX/WHBAR Yearn strategy](https://github.com/AlphaYields/tokenized-strategy-foundry-mix)
- [Hokanews: SaucerSwap share of Hedera TVL](https://www.hokanews.com/2026/12/saucerswap-accounts-for-roughly-85-of.html)
- [Stader for Hedera docs](https://beta.staderlabs.com/docs-v1/hedera/stader-for-hedera/)
- [Outposts: HBARx commission 12 %](https://outposts.io/project/stader-sd/article/stader-increases-hbarx-commission-to-12-cmtct042q000104lcxotuzuyf)
- [hedera-dev/hak-stader-plugin](https://github.com/hedera-dev/hak-stader-plugin)
- Mainnet mirror node: `/api/v1/accounts/0.0.1412503`, `/api/v1/tokens/0.0.834116`
