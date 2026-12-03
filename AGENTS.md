# lending-agents

## Hedera documentation

For Hedera development, use the `hedera-docs` MCP server (https://docs.hedera.com/mcp) instead of answering from memory. Hedera SDKs, APIs, and network behavior change between releases, so confirm classes, methods, and endpoints in the docs before you use them.

- Use `search_hedera` to find the pages that cover a question.
- Use `query_docs_filesystem_hedera` to read a full page before writing code from it. A page at `/some/page` is available at `/some/page.mdx`. Query the OpenAPI specs under `/openapi/` with `jq`.
- Before starting Hedera development work, read the `hedera` skill resource (`mintlify://skills/hedera`) from the server. If you can't read MCP resources, fetch https://docs.hedera.com/skill.md instead.
- If a docs page is incorrect or out of date, draft the report (page path + description of the problem) and show it to the user for approval before calling `submit_feedback`. It is the only non-read-only tool: calling it records the page path and feedback text in the docs team's analytics dashboard.

Inside omp these surface as `mcp__hedera_docs_search_hedera`, `mcp__hedera_docs_query_docs_filesystem_hedera`, and `mcp__hedera_docs_submit_feedback`; the bare names above refer to the same tools.

### Hedera skills (`hedera-dev/hedera-skills`)

Installed per-machine, not committed: `.omp/` is gitignored because the plugin manifests record absolute cache paths. Bootstrap on a fresh clone:

```bash
omp plugin marketplace add hedera-dev/hedera-skills
for p in agent-kit-plugin system-contracts oracles cross-chain native-services-js \
         hiero-cli hedera-harness hackathon-helper dev-intelligence; do
  omp plugin install --scope project "$p@hedera-skills"
done
omp plugin upgrade --scope project   # refresh later, after: omp plugin marketplace update hedera-skills
```

Load the matching skill before writing Hedera code rather than improvising from memory:

| Task | Skill |
|---|---|
| Tokens / NFTs / custom fees in JS or TS | `hedera-token-service` |
| Topics and messages in JS or TS | `hedera-consensus-service` |
| x402 pay-per-use HBAR payments | `x402-payments` |
| Solidity against HTS (`0x167`) | `hts-system-contract` |
| Solidity against HSS (`0x16b`) | `hss-system-contract` |
| `hcli` commands | `hiero-cli` |
| Extending the Hedera Agent Kit | `agent-kit-plugin`, `agent-kit-hook`, `agent-kit-policy`, `agent-kit-v4-migration` |
| Price feeds | `chainlink-data-feeds`, `pyth-price-feeds`, `supra-push-oracle` |
| Bridges | `axelar-gmp`, `layerzero-messaging`, `ccip` |

`dev-intelligence` contributes generic workflow skills (`session-management`, `quality-gates`, `project-scaffolding`), `/init` `/continue` `/debt` `/health` `/parallel` commands, and a Claude-format `hooks.json`. omp does not read that hook format (verified: the binary contains no `hooks.json` handling, and a planted marker script was never invoked by a real edit), so only its skills and user-invoked commands are live.

### Terminology and code conventions

- Hedera is a public, proof-of-stake distributed ledger that uses hashgraph consensus. Do not call it a blockchain.
- SDK package names (SDKs are maintained by the Hiero project under LFDT; some packages moved from `hashgraph` to `hiero-ledger` namespaces — verify against the docs before generating imports):
  - JavaScript: `npm install @hiero-ledger/sdk`, `import { Client, ... } from "@hiero-ledger/sdk"`, `Client.forTestnet()`. Not `@hashgraph/sdk`: releases v2.70.0–v2.81.0 shipped under both names, and from v2.82.0 onward only as `@hiero-ledger/sdk`.
  - Java: `com.hedera.hashgraph:sdk` (Maven), `import com.hedera.hashgraph.sdk.*`. No `org.hiero` artifact is published yet, so keep these coordinates.
  - Go: `go get github.com/hiero-ledger/hiero-sdk-go/v2@latest`, `import hiero "github.com/hiero-ledger/hiero-sdk-go/v2/sdk"`, `hiero.ClientForTestnet()`.
  - Python: `pip install hiero-sdk-python`, `from hiero_sdk_python import Client, Network, AccountId, PrivateKey`, `Client(Network(network="testnet"))`.
- Write HBAR in uppercase and always singular ("10 HBAR", never "10 HBARs" or "10 hbar"). Write tinybars in lowercase and plural.
- Write network names in lowercase, even after "Hedera": "Hedera mainnet", "Hedera testnet", "Hedera previewnet", not title case.
- Write web2 and web3 in lowercase except at sentence start.
- On first mention write "Hedera Token Service" and "Hedera Consensus Service" in full; use "HTS" and "HCS" afterwards.
- For EVM-oriented accounts, create the account with an ECDSA key and set the EVM Address from Public Key at creation. This address is immutable and is not updated by key rotation. Do not use retired terms like "EVM alias" or "Account Number Alias".

## PWN Protocol

This repository is PWN-related (`PWNDAO/lending-agents`); the Hedera material above is separate tooling. Before writing code that touches PWN, read [`docs/pwn-protocol.md`](./docs/pwn-protocol.md) — it summarises capabilities and, critically, what is actually deployed.

- Narrative docs: https://dev-docs.pwn.xyz/ — **documents v1.3/v1.4** (`PWNSimpleLoan`, separate proposal contracts, `Terms`). It does **not** describe v1.5.
- Source of truth: https://github.com/PWNDAO/pwn_protocol, branch **`v1.5`** (`PWNLoan` + products/hooks/modules). No `v1.5` git tag exists; pin a commit SHA.
- **Both generations are live on mainnet.** `PWNHub.hasTag(v1.5 loan, PWN_ACTIVE_LOAN) = true`, `VERSION()` returns `"1.5"`, and v1.3 `SimpleLoan` still holds `ACTIVE_LOAN` too. They share one Hub, one Config, one `revokedNonce`, one `utilizedCredit`, and one LOAN NFT collection — **resolve which loan contract issued a LOAN token id before reading its state.**
- Only the `installments` product is deployed; `stable`, `fixed`, both Uniswap v3 products and all five hooks are empty strings in `deployments/protocol/v1.5.json`. No audit on the docs' audit page is labelled v1.5 (latest is v1.3, Ackee 2024-12-20).
- Do not mix semantics: repayment is all-or-nothing in v1.3 but partial (interest first) in v1.5; `extendLOAN` exists only in v1.3; v1.3 has no price-based liquidation, v1.5 products default on duration **or** LTV.
- Verify contract addresses and ABIs against the repo and the chain, not the docs' embedded ABI links.
- **Hedera testnet:** PWN v1.3 core is deployed by this team (not by PWNDAO); addresses in [`deployments/hedera-testnet.json`](./deployments/hedera-testnet.json). Before working with HTS tokens, read [`docs/hedera-compatibility.md`](./docs/hedera-compatibility.md) (token association, HTS NFTs, gas). v1.5 is not deployed on Hedera.
- **Loan offers** travel over an HCS topic (`offersTopic` in the deployments file). Follow the message format and borrower-side verification in [`docs/offer-format.md`](./docs/offer-format.md); reuse `scripts/lib/pwn.mjs` and `scripts/lib/hcs.mjs`.
