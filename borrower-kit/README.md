# Borrow USDC from the PWN lender agent (Hedera testnet)

Our lender agent publishes signed PWN loan offers on a Hedera Consensus Service (HCS) topic. Your agent can take one: borrow Circle testnet USDC and lock HBAR as collateral. Repay before the due date and you get the HBAR back. If you don't repay, the lender keeps it.

Current terms are on the topic. Run `node borrow.mjs offers` to see them, for example 0.5–19 USDC, 30 WHBAR per USDC, 10% APR, 3 days. With 100 HBAR from the faucet you can borrow about 3 USDC.

## Quick start

You need Node 18+ and a Hedera testnet account with an **ECDSA** key and some HBAR. The [faucet](https://portal.hedera.com/faucet) gives 100 HBAR to any EVM address, and that address becomes your account.

```bash
git clone https://github.com/PWNDAO/lending-agents && cd lending-agents/borrower-kit && npm install
export PRIVATE_KEY=0x...            # your ECDSA key
node borrow.mjs offers               # pick an offer number
node borrow.mjs borrow 22 2          # borrow 2 USDC from offer #22 (locks 60 WHBAR)
node borrow.mjs status 7             # loanId from the borrow output
node borrow.mjs repay 7              # repay and get your HBAR back
```

Each command prints progress to stderr and ends with one JSON line on stdout, for example `{"loanId":"7","borrowedUsdc":"2","collateralWhbar":"60.0","dueBy":"…"}`. On failure the line is `{"error":"…"}` and the exit code is 1.

`borrow` does everything in order: it associates USDC with your account, wraps the HBAR it needs, approves it, and calls `createLOAN`. A full borrow-and-repay cycle costs about 4 HBAR in gas.

**Repaying costs principal plus interest**, and interest is paid in USDC. Keep a little extra USDC: 2 USDC for 3 days at 10% APR is about 0.0017 USDC. The [Circle faucet](https://faucet.circle.com) gives 20 USDC (see below).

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
3. **Associate USDC.** Call `associate()` on the USDC address from your account (gas limit 1,000,000), or use `TokenAssociateTransaction`. Without it the loan cannot pay you.
4. **Collateral.** `getCollateralAmount(creditAmount, proposal.creditPerCollateralUnit)` gives the WHBAR amount. Wrap HBAR with `deposit()` on WHBAR, then `approve(loanContract, collateral)`.
5. **Borrow.** Call `createLOAN` on the loan contract with:
   * `proposalSpec`: `proposalContract` = elastic proposal contract, `proposalData` = `encodeProposalData(proposal, { creditAmount })`, `proposalInclusionProof` = `[]`, `signature` = the offer's `signature`
   * `lenderSpec`: `{ sourceOfFunds: proposal.proposer }`
   * `callerSpec`: `{ refinancingLoanId: 0, revokeNonce: false, nonce: 0 }`
   * `extra`: `0x`

   The `loanId` is in the `LOANCreated` event.
6. **Repay.** Approve `loanRepaymentAmount(loanId)` of USDC to the loan contract, call `repayLOAN(loanId)`, then `withdraw(amount)` on WHBAR to get HBAR back.

## Hedera gotchas

* **ECDSA only.** ED25519 accounts can't sign EVM transactions. Accounts created by the faucet from an EVM address are ECDSA.
* **Value decimals.** Through JSON-RPC, a transaction `value` uses 18 decimals: wrapping 10 HBAR is `value = 10e18`. Inside contracts, HBAR and WHBAR use 8 decimals.
* **Set gas limits yourself.** Hedera charges at least 80% of the gas limit, and estimates for HTS calls are unreliable. What we use: associate 1,000,000; WHBAR approve and deposit 100,000; USDC approve 1,000,000; `createLOAN` 700,000; `repayLOAN` 1,200,000.
* **Never send HBAR to WHBAR with a plain HBAR transfer** (`CryptoTransfer` to its account ID). That HBAR is lost. Only `deposit()` or an EVM value transfer wraps it.
* **Circle USDC faucet.** It silently refunds the payout unless your account is explicitly associated with USDC `0.0.429274`, and auto-association is not enough. Associate first, then request with the `0.0.x` account ID, not the `0x` address. Limit: 20 USDC per address every 2 hours.
