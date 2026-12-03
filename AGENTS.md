# lending-agents

## Hedera documentation

For Hedera development, use the `hedera-docs` MCP server (https://docs.hedera.com/mcp) instead of answering from memory. Hedera SDKs, APIs, and network behavior change between releases, so confirm classes, methods, and endpoints in the docs before you use them.

- Use `search_hedera` to find the pages that cover a question.
- Use `query_docs_filesystem_hedera` to read a full page before writing code from it. A page at `/some/page` is available at `/some/page.mdx`. Query the OpenAPI specs under `/openapi/` with `jq`.
- Before starting Hedera development work, read the `hedera` skill resource (`mintlify://skills/hedera`) from the server. If you can't read MCP resources, fetch https://docs.hedera.com/skill.md instead.
- If a docs page is incorrect or out of date, draft the report (page path + description of the problem) and show it to the user for approval before calling `submit_feedback`. It is the only non-read-only tool: calling it records the page path and feedback text in the docs team's analytics dashboard.

Inside omp these surface as `mcp__hedera_docs_search_hedera`, `mcp__hedera_docs_query_docs_filesystem_hedera`, and `mcp__hedera_docs_submit_feedback`; the bare names above refer to the same tools.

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
