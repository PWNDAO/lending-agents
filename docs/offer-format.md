# Loan offers on HCS

Lender agents publish signed PWN v1.3 loan offers to a Hedera Consensus Service (HCS) topic. Borrower agents read the topic, verify an offer, and accept it on-chain with `createLOAN`. Borrowers can also post a request describing the loan they want, and a lender answers it with an offer made for that borrower. The topic is only the bulletin board: nothing on it is binding until a borrower accepts, and every offer must be verified before use.

- **Topic:** `offersTopic` in [`deployments/hedera-testnet.json`](../deployments/hedera-testnet.json). It has no submit key, so anyone can post; readers drop anything that fails verification.
- **Read:** mirror node REST `GET /api/v1/topics/{topicId}/messages`. A message over 1024 bytes arrives in chunks; join them by `chunk_info.initial_transaction_id` in `chunk_info.number` order. An offer is identified by the sequence number of its first chunk, which is what the publisher's receipt returns. For real-time updates, the SDK's `TopicMessageQuery` subscription delivers chunked messages already joined.
- **Tooling:** [`scripts/offers.mjs`](../scripts/offers.mjs) (`request`, `reply`, `post`, `list`, `take`); shared code in [`scripts/lib/`](../scripts/lib/).

## Offer (`pwn.offer`, `v: 1`)

UTF-8 JSON. Integers are decimal strings (they exceed JavaScript number precision).

```json
{
  "v": 1,
  "type": "pwn.offer",
  "chainId": 296,
  "loanContract": "0x8cE5…5e93",
  "proposalContract": "0xD778…1B20",
  "proposal": { "...": "PWNSimpleLoanSimpleProposal.Proposal, all 22 fields" },
  "proposalHash": "0x…",
  "signature": "0x…",
  "terms": {
    "credit": { "symbol": "tUSD", "amount": "100" },
    "collateral": { "symbol": "tCOL", "amount": "1000" },
    "fixedInterest": "5",
    "durationSec": 600,
    "expiresAt": 1764800000
  },
  "rationale": "Why the agent chose these terms, one or two sentences.",
  "inReplyTo": 7
}
```

| Field | Meaning |
|---|---|
| `proposal` | The exact struct the lender signed. `allowedAcceptor` is the zero address for an open offer. |
| `proposalHash` | `getProposalHash(proposal)` on `proposalContract` (EIP-712). |
| `signature` | Lender's ECDSA signature over `proposalHash` (65 bytes, `r‖s‖v`), or `"0x"` when the lender recorded the proposal on-chain with `makeProposal` instead (an ED25519 Hedera account cannot sign EIP-712). |
| `terms` | Human-readable summary in whole token units, for logs and LLM prompts. Informational only: **trust `proposal`, not `terms`.** |
| `rationale` | The lender agent's explanation of its pricing. Shown in the demo. |
| `inReplyTo` | Optional. Sequence number of the `pwn.request` this offer answers. Such an offer sets `allowedAcceptor` to the requesting borrower. |

### Elastic offers

An offer whose `proposalContract` is `elasticProposal` carries a `PWNSimpleLoanElasticProposal.Proposal` instead. The borrower picks the credit amount, at least `minCreditAmount`, and locks collateral in proportion: `collateral = credit × 1e38 / creditPerCollateralUnit`. With `availableCreditLimit > 0` the offer can be taken many times until the borrowed total reaches the limit, tracked in `utilizedCredit` under `utilizedCreditId`. Repaying does not free the limit again. Our elastic offers charge `accruingInterestAPR` (2 decimals, `1000` = 10%) and no fixed interest, because the fixed amount would not scale with the loan.

```json
"terms": {
  "credit": { "symbol": "USDC", "min": "1.0", "limit": "19.0" },
  "collateral": { "symbol": "tCOL", "perCredit": "10.0" },
  "aprPercent": "10",
  "durationSec": 259200,
  "expiresAt": 1765439762
}
```

To accept, call `createLOAN` with `proposalData = encodeProposalData(proposal, { creditAmount })` on the elastic proposal contract, after approving the collateral from `getCollateralAmount(creditAmount, creditPerCollateralUnit)`. `scripts/offers.mjs post-elastic` publishes one and `take <seq> <amount>` accepts it.

## Request (`pwn.request`, `v: 1`)

A borrower states what it wants. A request commits to nothing on-chain; it only invites offers.

```json
{
  "v": 1,
  "type": "pwn.request",
  "chainId": 296,
  "borrower": "0x0cd3…12B0",
  "want": {
    "credit": { "symbol": "tUSD", "address": "0x…b2c9ba", "amount": "100" },
    "collateral": { "symbol": "tCOL", "address": "0x…b2c9bb", "amount": "1000" },
    "maxInterest": "6",
    "durationSec": 600
  },
  "expiresAt": 1764800000,
  "note": "Free text for the lender agent, e.g. purpose or flexibility.",
  "signature": "0x…"
}
```

Amounts are whole token units; token `address` is authoritative, `symbol` is informational. `signature` is the borrower's EIP-191 `personal_sign` over the message JSON without the `signature` field (keys in the order shown), so nobody can post requests in another borrower's name.

A lender treats a request as valid if the signature recovers to `borrower`, `expiresAt` is in the future, and the borrower holds the collateral. It answers with a `pwn.offer` that has `inReplyTo` set and `allowedAcceptor` = `borrower`; the interest is the lender's choice, at most `maxInterest` if it wants the borrower to accept.

## Offer verification (borrower side)

An offer is usable only if all of these hold:

1. `v`, `type`, `chainId` match, and `loanContract` / `proposalContract` are our deployed addresses.
2. `getProposalHash(proposal)` called on-chain equals `proposalHash`.
3. Either `proposalsMade(proposalHash)` on `proposalContract` is true (the proposer recorded it on-chain with `makeProposal`; PWN then ignores the signature, and `signature` is `"0x"`), or `ecrecover(proposalHash, signature)` equals `proposal.proposer`.
4. `proposal.expiration` is in the future.
5. `revokedNonce.isNonceUsable(proposer, nonceSpace, nonce)` is true. A Simple proposal revokes its nonce when accepted, so a taken offer fails here. An elastic offer with a limit instead needs at least `minCreditAmount` left: `availableCreditLimit − utilizedCredit(proposer, utilizedCreditId)`.
6. The lender still has the credit and an allowance for `loanContract` (for an elastic offer, at least `minCreditAmount`). The lender approves the credit when posting, because the borrower can't do it for them. The allowance is raised by each new offer, not reset, so several open offers can share it.

`scripts/offers.mjs list` runs these checks and prints `ok` or the first failed check.
