# Proposing transactions to a Hedera user wallet

Research date: **2026-12-03**. Every address, bytecode size, RPC answer and fee below was read from Hedera mainnet (chain ID `295`), Hedera testnet (`296`), the mirror node REST API, or the live Safe Transaction Service — not from memory. Commands that produced each result are in [§9](#9-how-to-reproduce).

Question: an agent or service should be able to *suggest* a transaction that the user's wallet later reviews and signs — Safe Transaction Service style — on Hedera. Does that require deploying ERC-4337, or is one of the existing account-abstraction providers enough, or is Hedera's native machinery better?

## Verdict

**You do not need to deploy anything.** Three independent, already-live paths exist, and they are not alternatives to each other — they cover different shapes of "propose":

| Shape of the proposal | Mechanism | Deployed on Hedera today? |
|---|---|---|
| "Here is a transaction, sign it with your wallet" — single signer, arbitrary HAPI or EVM payload | **Hedera scheduled transaction** (`ScheduleCreate`) + `signSchedule()` on the schedule's EVM facade | Yes, protocol-level since 2019; facade since consensus node 0.59 |
| "Propose to a team treasury; N-of-M owners approve, anyone executes" | **Safe v1.3.0** + **Safe Transaction Service** (Palmera / Keyper deployment) | Yes — 137 Safes on mainnet, 73 with executed transactions |
| "Gasless / batched / sponsored, arbitrary smart-account logic" | **ERC-4337** EntryPoint v0.6/v0.7/v0.8 at canonical addresses | EntryPoint is live; **no hosted bundler exists** — you run one |

ERC-4337 on Hedera is *deployable and already deployed*, but the relay implements no bundler methods, so "use an existing AA provider" fails: Pimlico, Biconomy and ZeroDev list 100+ EVM chains and none of them list Hedera ([Pimlico supported chains](https://docs.pimlico.io/guides/supported-chains) has no `295`/`296`; Biconomy and ZeroDev `llms.txt` contain zero mentions of Hedera). Running your own bundler is the only 4337 route, and for a propose-then-sign workflow it buys nothing that the two paths above lack.

For this repo's actual workload — an agent proposing a **PWN loan acceptance or repayment** to a user wallet — use the **scheduled-transaction path** for one-shot user approvals, and **Safe** only when the "user" is a treasury with multiple signers.

## 1. What is actually on the chain

Bytecode is compared by `keccak256` against the same address on Ethereum, so "identical" means the audited byte-for-byte artefact, not a lookalike.

| Contract | Address | mainnet | testnet |
|---|---|---|---|
| EntryPoint v0.6 | `0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789` | 23,689 B, identical | 23,689 B, identical |
| EntryPoint v0.7 | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` | 16,035 B, identical | 16,035 B, identical |
| EntryPoint v0.8 | `0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108` | 21,738 B, **34 bytes differ** | same |
| Safe singleton (L1) v1.3.0 | `0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552` | 22,958 B, identical | identical |
| Safe singleton L2 v1.3.0 | `0x3E5c63644E683549055b9Be8653de26E0B4CD36E` | 23,800 B, identical | identical |
| SafeProxyFactory v1.3.0 | `0xa6B71E26C5e0845f74c812102Ca7114b6a896AB2` | 3,774 B, identical | identical |
| MultiSendCallOnly v1.3.0 | `0x40A2aCCbd92BCA938b02010E17A5b8929b49130D` | 410 B, identical | identical |
| CompatibilityFallbackHandler v1.3.0 | `0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4` | 5,492 B, identical | 5,492 B, identical |
| SignMessageLib v1.3.0 | `0xd53cd0aB83D845Ac265BE939c57F53AD838012c9` | **absent**; deployed at `0xA65387F16B013cf2Af4605Ad8aA5ec25a2cbA3a2` (966 B, identical) | 966 B at canonical address, identical |
| Safe v1.4.1 (all contracts) | — | **absent** | present, identical to Ethereum |
| Safe4337Module v0.2.0 / v0.3.0 | `0x75cf11467937ce3F2f357CE24ffc3DBF8fD5c226` / `0xa581c4A4DB7175302464fF3C06380BC3270b4037` | **absent** | 8,373 B / 8,489 B |
| SafeModuleSetup v0.2.0 | `0x2dd68b007B46fBe91B9A7c3EDa5A7a1063cB5b47` | **absent** | 547 B |

The 34-byte EntryPoint v0.8 difference is exactly the immutables block — the chain ID push (`0x…0127` on mainnet, `0x…0128` on testnet) plus one deployment hash. That is a correct per-chain deployment, not a patched contract.

Safe v1.3.0 on mainnet is the **Palmera** deployment: [safe-deployments PR #1172](https://github.com/safe-global/safe-deployments/pull/1172) added chain `295` for v1.3.0 only. That is why v1.4.1 is missing on mainnet and present on testnet — the registry entry is v1.3.0-scoped, so pin v1.3.0 and do not assume "Safe at canonical address" implies the latest version.

### The live Safe Transaction Service

The public Safe client gateway at `https://api-hedera-mainnet-client-gateway.palmeradao.xyz/v1/chains` lists exactly two chains and resolves each to its transaction service:

| chain ID | name | transactionService |
|---|---|---|
| 295 | hedera-mainnet | `https://prod.hedera-mainnet.keypersafe.xyz` |
| 296 | hedera-testnet | `https://prod.hedera-testnet.keypersafe.xyz` |

`GET /api/v1/about/` on both returns `Safe Transaction Service` version **5.43.0**. The UI is `https://multisig.hedera.foundation` (Safe-whitelabel, "compatible with Safe smart accounts on Hedera, deployed and maintained by Palmera"). Chain config reports `recommendedMasterCopyVersion: 1.3.0+L2` and features `PROPOSERS`, `EIP1271`, `SAFE_APPS`, `NATIVE_WALLETCONNECT`.

Usage is real, not a demo: **137** Safes created via the canonical factory on mainnet (77 on testnet), **73** of them with `nonce > 0`, thresholds distributed 1/N×85, 2/N×41, 3/N×10, 4/N×1. Example executions:

| Safe | nonce | what | gas | fee |
|---|---|---|---|---|
| `0xEdc2909d4Bc0444d483f9bdCe5ecF51a34E35715` | 8 | `MultiSendCallOnly` batch, `operation = 1` (delegatecall) | 785,326 | 0.777 HBAR |
| `0xEdc2909d4Bc0444d483f9bdCe5ecF51a34E35715` | 10 | HBAR transfer | 59,889 | 0.067 HBAR |
| `0x116Fc3db1EadBF680E87aB991704ED679aC499ce` | 10 | 3-of-5 treasury, still active | — | — |

Owners are ordinary Hedera accounts — ECDSA (`0xfe0b25…` = `0.0.10920492`) and ED25519 (`0x0000…A6c30E` = `0.0.10928910`, long-zero form). An ED25519 owner can own a Safe; it just cannot *sign* a Safe EIP-712 hash with `ecrecover` alone — that path needs `isAuthorizedRaw`/`isAuthorized` (see §4).

### Proposal writes are signature-gated (verified by failing)

`POST /api/v1/safes/{safe}/multisig-transactions/` on the Hedera service enforces exactly what the public Safe spec says:

- sender that is not an owner or delegate → `422 "Sender=0xEdc2… is not an owner or delegate. Current owners=[…]"`.
- owner sender with a bogus signature → signature verification failure, i.e. the service asks the chain. On one Safe the upstream `rpc-proxy` returned 400 (that Safe's owner list is stale relative to the proxy's view); on the other the check ran and rejected.
- `GET /api/v1/delegates/?safe=…` → `{"count":0}`: delegate-based proposing works, it is just unused on these Safes.

So: an agent **cannot** fabricate a proposal. It either holds an owner key, is a registered delegate (delegate registration itself is an EIP-712 signed request from the delegator), or it hands the unsigned payload to the owner out-of-band. That is the correct security property, and it is the one thing to design around.

## 2. The Hedera-native path: scheduled transactions + the EVM facade

This is the path most people miss, because the two Hedera docs describe it in different places.

`ScheduleCreateTransaction` puts a **transaction body** on the network with an expiry of up to 62 days, a memo, an optional admin key (needed if you want to be able to delete it), an optional distinct fee payer, and a `waitForExpiry` flag. It executes the moment the last required signature arrives, or at expiry if `waitForExpiry` is set. `ScheduleSignTransaction` adds a signature later; the network re-checks the signature set **on every sign**, and executes immediately when satisfied.

Critically, the schedule is addressable as a contract: `eth_getCode` on a schedule's solidity address returns a **delegation indicator**:

```
0xef0100000000000000000000000000000000000000016b     // → HSS at 0x16b
```

So an EOA can call `signSchedule()` (`0x06d15889`) **directly on the schedule address with an ordinary EVM transaction**. HIP-755 says this explicitly: the facade exists so that "DApps may enable EOA's to transaction with multi sig scheduled transactions. This flow suits EVM native wallets like Metamask where it's not possible to expose HAPI details."

Caveat that matters for wallets: via `ecrecover`-style EOA signing the fee payer is the *calling* account, so the user pays ~0.019–0.021 HBAR per `ScheduleSign` (measured below). A real `eth_call` from a funded testnet account returned response code `71` (`INVALID_PAYER_ACCOUNT_ID`) because `eth_call` carries no payer — expected; only a real transaction exercises it. Native-wallet equivalents (`ScheduleSignTransaction` via HashPack/Kabila over `hedera_signAndExecuteTransaction`) also exist, but the DvP template warns "MetaMask cannot sign them" — true for the *native* path, false for the facade.

**What the agent can propose.** Any schedulable type as of consensus node 0.57: `TransferTransaction`, `TokenMint`, `TokenBurn`, `AccountCreate`, `AccountUpdate`, `FileUpdate`, `ContractExecute`, `ContractCreate`, `ContractUpdate`, `ContractDelete`, freeze transactions. `ContractExecuteTransaction` covers **PWN** `repayLOAN`, `createLOAN`, `claimLOAN` and any Hedera Token Service (HTS) operation.

**Where the "proposal" lives.** On-chain, queryable by anyone:

```
GET /api/v1/schedules/{scheduleId}
→ { creator_account_id, payer_account_id, expiration_time, wait_for_expiry,
    executed_timestamp, signatures: [{ public_key_prefix, type, consensus_timestamp }],
    transaction_body }
```

That is strictly better than a Safe queue for auditability: the proposal *is* a ledger entity with a schedule ID, visible in HashScan, and the signature set is public. `GET /api/v1/schedules?account.id=…` and `?transactiontype=SCHEDULECREATE` give you a per-user inbox with no server-side state at all.

**Contracts can also sign.** HSS `authorizeSchedule(address)` (`0xf0637961`) makes the calling contract sign with its `ContractKey` (`0.0.<contractId>`); `signSchedule(address, bytes)` (`0x358eeb03`) submits a protobuf `SignatureMap`, where the signed message is the concatenation of `shard || realm || scheduleNum`. This is how a *protocol* co-signs — e.g. a PWN-side contract authorizing the terms the user is approving.

**Contracts can also propose.** HIP-1215 (`scheduleCall`, `scheduleCallWithPayer`, `executeCallOnPayerSignature`, `hasScheduleCapacity`) lets a contract create a scheduled call to itself or another contract. Verified live on testnet: `hasScheduleCapacity(now+3600, 300000)` → `true`, and the `0x16b` facade is reachable. These calls never revert; they return `(int64 responseCode, address scheduleAddress)` and `22` is success. `scheduleCallWithPayer` / `executeCallOnPayerSignature` are the "wait for the user's signature, then run" shape — a contract-side proposer with the user as payer.

**Native multisig, without any contract.** Hedera account keys are structures: key lists (all-of) and threshold keys (k-of-n, nestable), plus contract-ID keys. So "2-of-3 approves" and "a contract must approve" are protocol features, not Solidity. Fee payer can differ from the signer, so sponsorship needs no paymaster. This is *account abstraction at the protocol layer* and it is worth preferring over 4337 wherever the requirement is authorization rather than arbitrary execution.

## 3. ERC-4337: deployed, permissionless, unbundled

EntryPoint v0.6, v0.7 and v0.8 are at canonical addresses on both networks with byte-identical (v0.6/v0.7) or correctly-immutable (v0.8) bytecode. They are functional: `supportsInterface(0x01ffc9a7)` → `true` on v0.7, `getNonce(address,uint192)` and `balanceOf(address)` answer on both versions, `getDepositInfo` returns a struct.

But the JSON-RPC relay is **not** a bundler:

| RPC method | mainnet + testnet |
|---|---|
| `eth_estimateUserOperationGas` | `-32601 Method not found` |
| `eth_supportedEntryPoints` | `-32601 Method not found` |
| `eth_callBundle` | `-32601 Method not found` |
| `debug_traceCall` | `-32601 Not yet implemented` |
| `eth_chainId` / `eth_gasPrice` | fine (`0x127` / `0x128`) |

`web3_clientVersion` → `relay/0.82.0` (mainnet), `0.83.0` (testnet). EntryPoint contracts show almost no activity: the newest calls into `0.0.7136391` (v0.7) are from `0x…7f52bc` at `1754060074`, and `0.0.7136364` (v0.6) last saw traffic at `1763710814`. Nobody is bundling.

`handleOps` is permissionless, so a self-hosted bundler (Alto, or ~200 lines of TypeScript) works today against these EntryPoints — but you then own bundling, reputation, gas accounting and nonce management. For a propose-then-sign workflow that is pure cost: 4337's value is *sponsorship and batching*, and Hedera already gives sponsorship natively (separate fee payer) and batching natively (a schedule wrapping `ContractExecute`, or Safe `MultiSend`).

**EIP-7702 is not available.** HIP-1340 (EOA Code Delegation) is `status: Approved`, `hedera-acceptance-decision: Accepted`, but ships **deactivated** in Release 77. The docs are unambiguous: "Type 4 transactions are not accepted", "`eth_getCode(eoa)` continues to return empty for externally owned accounts", and the relay rejects Type 4 with error `-32611`. So the modern "EOA *is* the smart account" route is closed until the network enables it. Note the delegation-indicator format is already in use for HTS/HSS facades (`0xef0100 || address`), which is why some tooling may *look* like 7702 works.

## 4. Signature verification is the real constraint

Whatever sits at the top, the wallet must produce something the chain accepts, and it must be verifiable by the party evaluating the proposal.

| Wallet key | Can sign a Safe EIP-712 `safeTxHash` directly? | Native `ScheduleSign` | HSS facade `signSchedule()` |
|---|---|---|---|
| ECDSA secp256k1 | yes (`ecrecover`, `0x6a761202` `execTransaction`) | yes | yes |
| ED25519 | **no** — needs `isAuthorizedRaw` / `isAuthorized` | yes | no (facade relies on the tx's inner ECDSA sig) |
| Threshold / key list | n/a as a Safe owner | yes | partially |
| Contract ID key | n/a | yes (`authorizeSchedule`) | yes |

HAS at `0x16a` (`isAuthorizedRaw(address,bytes32,bytes)` `0xb2a31da4`, `isAuthorized(address,bytes,bytes)` `0xb2526367`) checks the account's **current** key, including key lists and threshold keys, and works for ED25519. Two traps documented by Hedera and confirmed reading the docs:

- These functions report failure **in the return value, not by reverting**. A low-level `call` that only checks success accepts forged signatures. Use a typed interface and check `(responseCode == 22, authorized)`.
- On error they consume all forwarded gas. Cap it (`{gas: 100_000}`) and test on testnet.
- `isValidAlias(address)` returns a bare `bool` on-chain even though `IHederaAccountService.sol` declares `(int64, bool)` — declare your own interface or the decode fails.

If a Safe is going to accept ED25519 owners, it needs an `isAuthorized`-backed signature validator (Safe ≥1.3 supports `EIP1271` in the tx service, and the chain config advertises `EIP1271`). Plan for that explicitly; it is not free.

## 5. Costs, measured

Current `eth_gasPrice` is 1,690 gwei on mainnet (1.69 × 10⁻⁶ HBAR per gas) and 1,770 gwei on testnet (1.77 × 10⁻⁶). Fees below are `charged_tx_fee` from the mirror node — what was actually paid at the HBAR/USD rate of the day, so they do **not** equal gas × today's gas price.

| Operation | Fee |
|---|---|
| Safe `execTransaction`, simple transfer (59,889 gas) | 0.067 HBAR |
| Safe `execTransaction`, `MultiSend` batch (785,326 gas) | 0.777 HBAR |
| `ScheduleCreate` (observed, 3 samples) | 0.19 – 0.21 HBAR |
| `ScheduleSign` (observed) | 0.019 – 0.021 HBAR |
| Proposed: create a schedule wrapping one PWN `repayLOAN` | ≈ 0.21 HBAR + execution |
| Proposed: user signs it | ≈ 0.02 HBAR (user pays) |

The asymmetry is the point: **the proposer pays roughly 10× what the approver pays.** For an agent proposing to a user, the agent eats the creation cost and the user's approval is a fraction of a cent at any plausible HBAR price. Hedera prices fees in USD and converts at transaction time (HIP-1261 fee model), so these HBAR figures move with the exchange rate while the USD cost stays put.

## 6. Recommended architecture

Two entry points, one proposal store, and a strict rule that the proposer never touches a key.

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent / service
    participant P as Proposal API (yours)
    participant N as Hedera network
    participant W as User wallet
    participant X as Executor

    Note over A,X: Shape 1 — single signer, native schedule
    A->>P: intent (repayLOAN, terms, expiry)
    P->>N: ScheduleCreate(ContractExecute, admin key, expiry, memo)
    N-->>P: scheduleId (proposal is now a ledger entity)
    P-->>W: scheduleId + decoded body for review
    W->>N: signSchedule() on the schedule's EVM facade (or ScheduleSign)
    N-->>X: executes on last signature
    X->>N: (optional) reads GET /api/v1/schedules/{id}

    Note over A,X: Shape 2 — team treasury, N-of-M
    A->>P: intent
    P-->>W: unsigned Safe payload (to, value, data, operation, nonce)
    W->>W: Safe UI / SDK computes safeTxHash, owner signs
    W->>P: POST multisig-transactions/ with owner signature
    P->>P: Safe Transaction Service stores proposal + confirmations
    X->>N: execTransaction when threshold reached
```

Design decisions that follow from the evidence:

1. **Proposal = ledger entity, not a database row.** Use `ScheduleCreate`. You inherit an ID, an expiry, an admin key, a public signature set, HashScan visibility, and zero server state. A database on top is a cache, and it can be rebuilt from the mirror node.
2. **The agent holds no user key, ever.** It creates schedules (fee payer = agent) and reads state. The user's wallet contributes exactly one signature. This mirrors the hosted Hedera Network MCP model, which is non-custodial by contract: it "builds and freezes transactions, then delivers them to your wallet", and the wallet "signs *and* sends".
3. **Reviewability is a hard requirement, and Hedera wallets are weak at it.** Hedera's own docs warn that "smart contract calls and file operations cannot be fully decoded by your wallet, so its display is not an independent check of what the transaction does." Your proposal UI must decode the `ContractExecute` callData against the target ABI (PWN's `repayLOAN`, amounts, token IDs) and show it next to the schedule ID. Do not rely on the wallet screen.
4. **Put `waitForExpiry` on anything time-bounded** so a fully-signed proposal does not execute early, and set an **admin key** so a withdrawn proposal can actually be deleted. Without an admin key the schedule is immutable and can only age out — up to 62 days of a live, signable proposal.
5. **Use Safe only when the approver is plural.** It costs a proxy deployment per treasury and depends on a third-party transaction service (Palmera/Keyper). For a single human wallet, the schedule path is cheaper, has no vendor, and is auditable on HashPack.
6. **Do not build on 4337 unless you need smart-account *logic*** (session keys, spending limits enforced in code, counterfactual accounts). Hedera covers sponsorship and batching natively; 7702 is off; no bundler vendor covers 295/296.

## 7. Risks and limits

| Risk | Evidence | Mitigation |
|---|---|---|
| Safe mainnet is **v1.3.0 only** | v1.4.1 bytecode absent on mainnet, present on testnet | Pin v1.3.0; test the upgrade path before any mainnet treasury exists |
| Dependence on a private transaction service | `prod.hedera-mainnet.keypersafe.xyz`, operated by Keyper/Palmera | Self-host `safe-transaction-service` against a Hedera RPC; the proposal data is recoverable from chain events |
| Wallet cannot display what it signs | Hedera docs, verbatim | Decode in your own UI; bind the review text to the schedule ID |
| Scheduled tx can sit signable for 62 days | `expiration_time` max `5356800` s | Admin key + short expiry on anything with authority |
| ED25519 owner silently can't sign a Safe hash | `ecrecover` cannot verify ED25519 | Route ED25519 through `isAuthorized`/`isAuthorizedRaw` validators |
| `isAuthorized*` gas griefing | docs: consumes all forwarded gas on error | Cap gas; check return values |
| 4337 without a bundler | relay returns `-32601` for all bundler methods | Self-host, or don't use 4337 |
| PWN-specific: which loan contract issued a LOAN NFT | `docs/pwn-protocol.md` — v1.3 and v1.5 share one LOAN collection | A proposal must carry the loan **contract** address, not just the loan ID |

## 8. Phasing

1. **Now — schedule-based proposals.** `ScheduleCreate(ContractExecute)` for PWN `repayLOAN`/`createLOAN`, agent as payer, admin key set, expiry ≈ 1 h, `waitForExpiry` off. Proposal inbox = `GET /api/v1/schedules?account.id=<user>`. Wallet support: HashPack native (works today); the EVM facade `signSchedule()` covers MetaMask users.
2. **Now — decode-and-review UI.** ABI-decode the scheduled body for PWN, plus the schedule ID and expiry. This is the part that actually protects the user.
3. **When the approver is plural — Safe v1.3.0 on mainnet.** Use the live Keyper transaction service for the proposal queue, keep `safeTxHash` recomputation client-side, and add an `isAuthorized` validator if any owner is ED25519.
4. **Later, only with a requirement 1–3 cannot meet — 4337.** Self-hosted bundler against EntryPoint v0.7 (byte-identical to Ethereum, `getNonce`/`getDepositInfo` verified live). Add Safe4337Module on testnet first — it is not deployed on mainnet.
5. **Watch HIP-1340.** Once EOA code delegation is enabled, the 4337 step collapses into "delegate the user's own EOA", which is why building a bespoke bundler now is poor timing.

## 9. How to reproduce

```bash
# Is this contract really deployed, and is it the same bytecode as on Ethereum?
curl -s https://mainnet.hashio.io/api -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getCode","params":["0x0000000071727De22E5E9d8BAf0edAc6f37da032","latest"]}' \
  | jq -r '.result' | wc -c

# Does the relay bundle user operations? (it does not)
for m in eth_supportedEntryPoints eth_estimateUserOperationGas eth_callBundle; do
  curl -s https://mainnet.hashio.io/api -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$m\",\"params\":[]}" | jq -c .
done

# Is there a Safe transaction service for Hedera, and where?
curl -s https://api-hedera-mainnet-client-gateway.palmeradao.xyz/v1/chains/295 | jq .transactionService
curl -s https://prod.hedera-mainnet.keypersafe.xyz/api/v1/about/ | jq '{name,version}'

# Read a real Safe's owners/threshold and its pending proposals
S=0xEdc2909d4Bc0444d483f9bdCe5ecF51a34E35715
curl -s "https://prod.hedera-mainnet.keypersafe.xyz/api/v1/safes/$S/" | jq '{version,threshold,owners}'
curl -s "https://prod.hedera-mainnet.keypersafe.xyz/api/v1/safes/$S/multisig-transactions/?limit=3" \
  | jq -r '.results[] | "\(.nonce) \(.isExecuted) \(.safeTxHash)"'

# A schedule's facade points at HSS, which is why an EOA can sign it
curl -s https://testnet.hashio.io/api -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getCode","params":["0x0000000000000000000000000000000000000740","latest"]}' | jq -r .result
# → 0xef0100000000000000000000000000000000000000016b

# The proposal itself, on chain
curl -s https://testnet.mirrornode.hedera.com/api/v1/schedules?limit=3 \
  | jq -r '.schedules[] | "\(.schedule_id) exec=\(.executed_timestamp) sigs=\(.signatures|length)"'
```

Sources: Hedera docs — [Schedule Transaction](https://docs.hedera.com/learn/core-concepts/transactions/scheduled), [HSS](https://docs.hedera.com/evm/hedera-services/system-contracts/schedule-service), [HAS](https://docs.hedera.com/evm/hedera-services/system-contracts/account-service), [Keys](https://docs.hedera.com/learn/core-concepts/keys), [Deploying / Pectra](https://docs.hedera.com/evm/development/deploying), [Hosted MCP](https://docs.hedera.com/solutions/ai/hosted-mcp-server), [DvP settlement](https://docs.hedera.com/solutions/finance/settle-dvp); HIPs — [755](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-755.md), [1215](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-1215.md), [1340](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-1340.md); Safe — [deployments PR #1172](https://github.com/safe-global/safe-deployments/pull/1172), [Queue Service overview](https://docs.safe.global/core-api/safe-queue-service-overview), [Hedera multisig UI](https://multisig.hedera.foundation).
