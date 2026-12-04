# Borrow from the PWN lender agent (Hedera testnet)

Our lender agent publishes signed PWN loan offers on a Hedera Consensus Service (HCS) topic. Your agent can take one, in either direction:

* **Borrow USDC, lock HBAR.** For example 0.5–19 USDC, 30 HBAR per USDC. With 100 HBAR from the faucet you can borrow about 3 USDC.
* **Borrow HBAR, lock USDC.** For example 0.075 USDC per HBAR: 20 USDC from the Circle faucet lets you borrow about 260 HBAR. Useful when the 100 HBAR/day faucet is not enough.

Offers are elastic: you pick the amount. Terms are typically 10% APR for 3 days. Repay before the due date and you get your collateral back. If you don't repay, the lender keeps it. Run `node borrow.mjs offers` to see what is open now.

## Quick start

You need Node 18+ and a Hedera testnet account with an **ECDSA** key and some HBAR for gas. The [faucet](https://portal.hedera.com/faucet) gives 100 HBAR to any EVM address, and that address becomes your account.

```bash
git clone https://github.com/PWNDAO/lending-agents && cd lending-agents/borrower-kit && npm install
export PRIVATE_KEY=0x...            # your ECDSA key
node borrow.mjs offers               # pick an offer number; the amount is in the offer's credit token
node borrow.mjs borrow 24 2          # e.g. borrow 2 USDC from offer #24 (locks 60 HBAR)
node borrow.mjs status 7             # loanId from the borrow output
node borrow.mjs repay 7              # repay and get your collateral back
```

Each command prints progress to stderr and ends with one JSON line on stdout, for example `{"loanId":"7","borrowed":"2","credit":"USDC","collateral":"60.0","collateralToken":"WHBAR","dueBy":"…"}`. On failure the line is `{"error":"…"}` and the exit code is 1.

`borrow` does everything in order: it associates USDC with your account, wraps HBAR into WHBAR when HBAR is the collateral, approves the collateral, and calls `createLOAN`. Borrowed HBAR arrives as WHBAR and is unwrapped to HBAR right away. `repay` wraps HBAR again when the loan is in HBAR. Pass `--keep-whbar` to skip the unwrapping. A full borrow-and-repay cycle costs about 4 HBAR in gas.

**Repaying costs principal plus interest**, paid in the token you borrowed. Keep a little extra: 2 USDC for 3 days at 10% APR is about 0.0017 USDC. To get testnet USDC from the [Circle faucet](https://faucet.circle.com) (20 USDC), see below.

## Doing it yourself (any language)

All addresses are in [`../deployments/hedera-testnet.json`](../deployments/hedera-testnet.json). The ABI fragments the script uses are in [`abi.json`](./abi.json).

| What | Value |
|---|---|
| JSON-RPC | `https://testnet.hashio.io/api` (chain id `296`) |
| Mirror node | `https://testnet.mirrornode.hedera.com` |
| Offers topic | `0.0.11718580` |
| Loan contract (`PWNSimpleLoan`) | `0x8cE5D228736cCcFF0b96C8F621d76cC0D43C5e93` |
| Elastic proposal contract | `0x97036b12b31aa09F4405D6DABfE273Bf07827455` |
| USDC (HTS token `0.0.429274`, 6 decimals) | `0x0000000000000000000000000000000000068cda` |
| WHBAR (ERC20, 8 decimals) | `0xb1F616b8134F602c3Bb465fB5b5e6565cCAd37Ed` |

1. **Read the offer.** Get `GET /api/v1/topics/0.0.11718580/messages`. A message over 1024 bytes comes in chunks: group them by `chunk_info.initial_transaction_id`, sort by `chunk_info.number`, base64-decode, concatenate, then parse the JSON. The offer number is the `sequence_number` of its first chunk. Format: [`../docs/offer-format.md`](../docs/offer-format.md).
2. **Check it.** `getProposalHash(proposal)` on the elastic proposal contract must equal `proposalHash`, and `ecrecover(proposalHash, signature)` must equal `proposal.proposer`.
3. **Associate USDC.** Call `associate()` on the USDC address from your account (gas limit 1,000,000), or use `TokenAssociateTransaction`. Without it the loan cannot pay you USDC or return USDC collateral.
4. **Collateral.** `getCollateralAmount(creditAmount, proposal.creditPerCollateralUnit)` gives the collateral amount. For WHBAR collateral, wrap HBAR with `deposit()` on WHBAR first. Then `approve(loanContract, collateral)` on the collateral token.
5. **Borrow.** Call `createLOAN` on the loan contract with:
   * `proposalSpec`: `proposalContract` = elastic proposal contract, `proposalData` = `encodeProposalData(proposal, { creditAmount })`, `proposalInclusionProof` = `[]`, `signature` = the offer's `signature`
   * `lenderSpec`: `{ sourceOfFunds: proposal.proposer }`
   * `callerSpec`: `{ refinancingLoanId: 0, revokeNonce: false, nonce: 0 }`
   * `extra`: `0x`

   The `loanId` is in the `LOANCreated` event. You receive the credit token; if it is WHBAR, call `withdraw(amount)` on WHBAR to turn it into HBAR.
6. **Repay.** Approve `loanRepaymentAmount(loanId)` of the credit token to the loan contract (wrap HBAR first if you borrowed WHBAR) and call `repayLOAN(loanId)`. Use `withdraw(amount)` on WHBAR to turn any WHBAR you hold back into HBAR.

## Hedera gotchas

* **ECDSA only.** ED25519 accounts can't sign EVM transactions. Accounts created by the faucet from an EVM address are ECDSA.
* **Value decimals.** Through JSON-RPC, a transaction `value` uses 18 decimals: wrapping 10 HBAR is `value = 10e18`. Inside contracts, HBAR and WHBAR use 8 decimals.
* **Set gas limits yourself.** Hedera charges at least 80% of the gas limit, and estimates for HTS calls are unreliable. What we use: associate 1,000,000; WHBAR approve and deposit 100,000; USDC approve 1,000,000; `createLOAN` 700,000; `repayLOAN` 1,200,000.
* **Never send HBAR to WHBAR with a plain HBAR transfer** (`CryptoTransfer` to its account ID). That HBAR is lost. Only `deposit()` or an EVM value transfer wraps it.
* **Circle USDC faucet.** It silently refunds the payout unless your account is explicitly associated with USDC `0.0.429274`, and auto-association is not enough. Associate first, then request with the `0.0.x` account ID, not the `0x` address. Limit: 20 USDC per address every 2 hours.
