# PWN on Hedera — compatibility notes

**Verdict:** PWN v1.3 runs on Hedera testnet unchanged with Hedera Token Service (HTS) fungible tokens. Two real loans went through (one repaid, one defaulted and claimed). Addresses: [`deployments/hedera-testnet.json`](../deployments/hedera-testnet.json).

## What works

* **Deploy:** all contracts fit the 24 KB limit (largest `PWNSimpleLoan` 19.9 KB). Deploying the v1.3 core costs ~30.5 HBAR ([`Deploy.s.sol`](../contracts/script/Deploy.s.sol); no PWNDeployer/CREATE2, no Chainlink proposal).
* **HTS fungible tokens** (USDC, HBARX, …) work as credit and collateral: they expose an ERC20 interface and pass PWN's asset check.
* **HBAR as collateral** via the official WHBAR (`0.0.5816542`, `0xb1F6…37Ed`, plain ERC20, 8 decimals, no association needed). `deposit()` with HBAR as the transaction value wraps it 1:1. A real testnet loan (USDC against WHBAR) was created and repaid on 2026-12-04.
* **Signatures:** EIP-712 offers work (chainId `296`). Agents must use **ECDSA** accounts; ED25519 accounts can't sign them.

## Hedera specifics to know

| Topic | What it means for us |
|---|---|
| **Token association** | A receiver must be associated with an HTS token. Solved in practice: our `PWNSimpleLoan` and agent accounts (created by sending HBAR to an ECDSA address) got unlimited auto-association (`-1`) and associate on first receipt. Check `max_automatic_token_associations` after every deploy. |
| **HTS NFTs** | Not usable as collateral: Hedera doesn't support `safeTransferFrom`, which PWN uses to return NFTs. PWN rejects them, so nothing gets stuck. Fix would be a small MultiToken change. |
| **Unsupported functions** | Calls like `permit`, `supportsInterface` or NFT `safeTransferFrom` don't revert on HTS tokens; they silently do nothing. Agents must not rely on `permit`. |
| **Token fees / keys** | Tokens with fractional fees, KYC, freeze or pause keys can fail transfers. Use plain tokens. |
| **Gas** | HTS calls are expensive: one `approve` ≈ 1.25 HBAR. A full loan cycle costs an agent pair ~5–6 HBAR. Funding a new address needs `--gas-limit 800000`. |

## Getting testnet USDC

Circle's testnet USDC is HTS token `0.0.429274` (EVM `0x0000000000000000000000000000000000068cda`, 6 decimals), from [faucet.circle.com](https://faucet.circle.com):

1. **Associate the token explicitly** (`TokenAssociateTransaction`): `cd scripts && node associate-token.mjs` does it for the deployer and both agents. Auto-association is not enough. The faucet accepts the request, moves 20 USDC to its sending account `0.0.11920`, never pays out, and refunds itself about 5 minutes later. Verified 2026-12-04: the same account type got nothing without manual association, and a fresh account with it got 20 USDC in under 3 minutes.
2. Select **Hedera Testnet** and enter the **account ID** (`0.0.x`). The faucet rejects `0x` EVM addresses for Hedera.
3. Limit: 20 USDC per address every 2 hours. A refunded request still counts.

## v1.3 vs v1.5

Everything above also applies to v1.5: it uses the same MultiToken transfer code and the same vault pattern, and all its contracts fit the size limit (`PWNLoan` 21 KB).

The difference is the oracle. **Every v1.5 product prices collateral through a Chainlink Feed Registry**, which Hedera doesn't have. Fixed, Stable and Uniswap products also liquidate by price. Options for v1.5 on Hedera:

1. Our own registry adapter over Chainlink / Pyth / Supra feeds. Keeps a shared oracle (the Bonzo attack vector).
2. Our own product where the lender signs the price or the collateral amount into the offer. No oracle, more work.

v1.3 needs neither: Simple and Elastic proposals carry the collateral amount or rate in the signed offer.

## How it was tested

* **Real testnet:** [`scripts/e2e-loan.mjs`](../scripts/e2e-loan.mjs) runs loans between the lender and borrower agent wallets with test HTS tokens (`tUSD` as credit, `tCOL` as collateral).
* **Simulated calls against testnet:** [`contracts/script/probe-hts.sh`](../contracts/script/probe-hts.sh) checks token behavior via mirror-node `eth_call` (no account needed).
* **Local fork (tested with Foundry 1.5.1):** [`contracts/test/PWNHederaE2E.t.sol`](../contracts/test/PWNHederaE2E.t.sol), with HTS emulated by `hedera-forking` (does not enforce association or fees).

```bash
cd contracts && git submodule update --init --recursive
forge test --fork-url hedera_testnet -vv
```

```bash
cd scripts && npm install && node e2e-loan.mjs repay
```
