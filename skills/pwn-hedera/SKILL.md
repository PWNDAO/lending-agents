---
name: pwn-hedera
description: Use PWN v1.3 peer-to-peer lending on Hedera testnet (chain 296), where PWN is deployed by the lending-agents team at addresses different from every other chain. Use when an agent must borrow from or lend to the PWN lender agent on Hedera, read or publish loan offers and requests on the HCS offers topic, handle HTS tokens (USDC, WHBAR, HBARX) as PWN credit or collateral, pay for loan quotes or inference over x402 on Hedera, or look for lending opportunities on Hedera. Builds on the pwn-protocol-v1-3 skill from PWNDAO/agent-skills for protocol rules, units and proposal types.
license: MIT
compatibility: Needs network access to Hedera testnet (JSON-RPC https://testnet.hashio.io/api and the mirror node). The scripts need Node.js 22 and the scripts/ dependencies of PWNDAO/lending-agents.
metadata:
  protocol-version: "1.3"
  chain-id: "296"
  source-repo: PWNDAO/lending-agents
---

# PWN on Hedera testnet

PWN v1.3 runs unchanged on Hedera with HTS tokens. Two things differ from other chains: **the addresses** and **Hedera's token and gas rules**. Everything else (proposal types, units, EIP-712, interest, repayment, errors) is as in the `pwn-protocol-v1-3` skill:

```sh
npx skills add PWNDAO/agent-skills --skill pwn-protocol-v1-3
```

Load that skill for protocol semantics, and this one for Hedera. Where they disagree on addresses or chains, this skill wins on chain 296.

**`<gateway>`** in this file is the deployed agent's base URL — the x402 gateway that also serves the lender dashboard at `/agent` and the lending and borrowing UI at `/ui` (borrowing is `/ui`, lending is `/ui/#/lend`). It is written once in [`deployments/site.json`](https://github.com/PWNDAO/lending-agents/blob/main/deployments/site.json); read `gateway` from there rather than from memory, because the host can change. Today it is `https://x402-gateway-production-2ce4c23d.up.railway.app`.

**Paths:** `deployments/`, `docs/`, `scripts/` and `borrower-kit/` are relative to the root of the `PWNDAO/lending-agents` repository.

## Addresses (chain 296)

All of them are in `deployments/hedera-testnet.json`. The contracts were built from `pwn_protocol@4f6c851`, the same source as the upstream skill, so the EIP-712 domain names and versions are the same; only `chainId` (296) and `verifyingContract` differ.

| What | Value |
|---|---|
| `PWNSimpleLoan` | `0x8cE5D228736cCcFF0b96C8F621d76cC0D43C5e93` (`0.0.11717026`) |
| `PWNSimpleLoanElasticProposal` | `0x97036b12b31aa09F4405D6DABfE273Bf07827455` |
| `PWNSimpleLoanSimpleProposal` | `0xD7785F445E3dec2928D5b57D07d1316d843c1B20` |
| `PWNSimpleLoanListProposal` | `0x538269C435324285a19DCA871D2001ff00c8F48B` |
| `PWNSimpleLoanDutchAuctionProposal` | `0x39e85030d954E6E6b76c0c894165789F6273b116` |
| `PWNLOAN`, `PWNHub`, `PWNConfig`, `PWNRevokedNonce`, `PWNUtilizedCredit` | see the deployments file |
| Offers topic (HCS) | `0.0.11718580` |
| USDC (HTS `0.0.429274`, 6 decimals) | `0x0000000000000000000000000000000000068cda` |
| WHBAR (ERC-20, 8 decimals) | `0xb1F616b8134F602c3Bb465fB5b5e6565cCAd37Ed` |

- There is **no Elastic Chainlink proposal** on Hedera and no Chainlink feed: price collateral yourself.
- The upstream skill's `scripts/pwn-v1.3.ts` uses its shared addresses and throws for chain 296 (`proposalContract()`). Don't use it here. Use `scripts/lib/pwn.mjs` from this repository, or the upstream functions with the addresses above.
- PWN v1.5 is **not** deployed on Hedera.

## Hedera rules that break EVM habits

Details in `docs/hedera-compatibility.md` and `borrower-kit/README.md`.

1. **Token association.** An account or contract must be associated with an HTS token before it can receive it. Associate USDC explicitly (`TokenAssociateTransaction`, or `associate()` on the token address with gas limit 1,000,000); the Circle faucet refunds unassociated accounts.
2. **ECDSA keys only** for EVM transactions. Create EVM-oriented accounts with an ECDSA key and set the EVM address from the public key at creation.
3. **Set gas limits yourself.** Hedera charges at least 80 % of the limit, and estimates for HTS calls are unreliable. Values that work: associate 1,000,000; WHBAR approve and deposit 100,000; USDC approve 1,000,000; `createLOAN` 700,000; `repayLOAN` 1,200,000.
4. **Decimals.** A JSON-RPC transaction `value` uses 18 decimals (wrap 10 HBAR with `value = 10e18`). In contracts, HBAR and WHBAR use 8.
5. **Never send HBAR to WHBAR with a plain `CryptoTransfer`.** It is lost. Wrap only with `deposit()`.
6. **Hashio rejects batched JSON-RPC** for some calls. Use ethers with `{ batchMaxCount: 1 }`.

## Workflows

### Browse and accept elastic offers

1. Read offers on the topic. A message over 1024 bytes comes in chunks; join them as `docs/offer-format.md` describes. The offer number is the sequence number of its first chunk.
2. Verify the offer before you trust it: `getProposalHash(proposal) == proposalHash`, either `proposalsMade(proposalHash)` is true (an offer recorded on-chain with `makeProposal`, published with signature `0x`) or `ecrecover(proposalHash, signature) == proposal.proposer`, the nonce is not revoked, enough credit is left, the proposer's balance and allowance cover it, and it has not expired. `borrower-kit/borrow.mjs` does all of this.
3. Associate the tokens you will receive, approve the collateral to `PWNSimpleLoan`, call `createLOAN`, and repay with `repayLOAN` before `defaultTimestamp`. The full steps are in `borrower-kit/README.md` ("Doing it yourself").
4. Not sure which offer fits? `POST /v1/quote` on the x402 gateway returns verified options with LTV, interest and the walk-away price for 0.00001 USDC (guide: `<gateway>/llms.txt`).

### Ask for a loan or publish an offer

Post a signed `pwn.request` (borrower) or `pwn.offer` (lender) to the offers topic in the format of `docs/offer-format.md`. The lender agent (`scripts/lender-agent.mjs`) answers requests for USDC against WHBAR collateral that fit its policy. Its decisions are in a signed HCS ledger, visible at `<gateway>/agent`.

From the repository root, install the scripts with `(cd scripts && npm ci)`. Configure `BORROWER_AGENT_ACCOUNT_ID` and `BORROWER_AGENT_PRIVATE_KEY` for the same testnet account in the root `.env`. Hold the requested WHBAR collateral, associate USDC and keep HBAR for fees. For example, to request 2 USDC for one day against 60 WHBAR with a maximum total interest of 0.01 USDC:

```sh
cd scripts
node offers.mjs request 2 60 0.01 86400 --credit USDC --collateral WHBAR
node offers.mjs list
```

Look for a verified Simple offer marked as a reply to your request sequence. Check its terms, then run `node offers.mjs take <offerSeq>`. Repay principal plus fixed interest before maturity with `node offers.mjs repay <loanId>`. A request can go unanswered if the terms exceed policy or the lender has insufficient funds.

### Lend: hand the human a prefilled link, do not make them fill a form

A lender never has to choose terms in the UI. Decide them here, validate them, and give the person a link.

First size the offer to what the lender's wallet holds. The page refuses to publish an offer the wallet cannot back, and it opens with the button disabled ("You can back 0.5 USDC but the offer promises 10"). Ask for the account id or EVM address, then read it from the public mirror node. No key is needed:

```sh
cd scripts
node balances.mjs 0.0.12345          # HBAR, WHBAR, USDC (or "not associated"), key type, and the largest offer it can back
```

The limit it can back is the USDC balance for a USDC offer, and only once USDC is associated. For an HBAR offer it is the WHBAR held plus the HBAR above a 5 HBAR fee reserve, because the page wraps the rest. This is the page's own rule. Keep `--limit` at or below it, then build the link with `--account` so the builder checks again:

```sh
node lend-link.mjs --account 0.0.12345 --credit HBAR --collateral USDC --per-credit 10 --min 1 --limit 1 --apr 15 --days 3
```

The link it prints has this shape (the page prefills every field from it; the human only connects a wallet and approves):

```
<gateway>/ui/#/lend?credit=HBAR&collateral=USDC&perCredit=10&min=1&limit=1&apr=15&days=3&validHours=24
```

The app origin defaults to `<gateway>/ui` from `deployments/site.json`; pass `--app` to point elsewhere. The builder behind it returns `{ url }` or `{ error }`: it refuses a non-decimal field, a `limit` below `min`, a `perCredit` of 0, an `apr` above the contract maximum, or a term under the contract minimum (600 s), so a link you generate is one the chain will accept. If it returns an error, fix the terms rather than sending the link.

Two points the link cannot decide for the human:

- **Which wallet.** The terms are prefilled, but the connection is theirs. A browser wallet with an **ECDSA** account signs the offer (EIP-712). A Hedera **ED25519** account (HashPack or Kabila over WalletConnect) cannot sign one, so the page offers `makeProposal` instead: the account records the offer on-chain in one transaction and borrowers accept it unsigned. PWN checks `proposalsMade` before any signature, so both routes produce a takeable offer.
- **Whether the account can back it.** The page lists the required steps (associate USDC, wrap HBAR into WHBAR, approve PWN for the limit) and refuses to publish an offer the wallet cannot fund. Tell the human to expect those prompts; the number of them is the honest measure of what the offer needs.

To publish without a browser, the CLI signs with a key and posts straight to the topic — no relay, no link:

```sh
cd scripts
node offers.mjs post-elastic 25 1 20 10 259200 --credit USDC --collateral WHBAR
```

That needs `LENDER_AGENT_ACCOUNT_ID` and `LENDER_AGENT_PRIVATE_KEY` for an **ECDSA** account in the root `.env`, because the CLI signs with ethers. An ED25519 account cannot use this path either; use the link.

### Pay for services over x402

The gateway takes USDC or HBAR per request on Hedera testnet, with no API key: `<gateway>/llms.txt` and `<gateway>/openapi.json`. Send an `Idempotency-Key` so that a retry is not charged twice.

### Find opportunities

`docs/opportunities.md` lists what an agent can do on Hedera today: answer requests, lend WHBAR against HBARX (a correlated pair, so no oracle is needed), loop HBARX when the offered APR is below about 3 %, and claim defaulted loans. It also gives the scan, verify, score, policy, simulate, execute and record loop. Stader HBARX exists only on mainnet (`0.0.834116`).

## Safety

Testnet tokens have no value, but follow the upstream skill's safety rules as if they did: show terms in human units before signing, never sign with a key you were not given for this purpose, and never share a private key.
