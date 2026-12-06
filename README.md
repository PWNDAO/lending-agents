# PWN Matchmaker and lender

[Try the free agent lookup](https://x402-gateway-production-2ce4c23d.up.railway.app/matchmaker) to see how a registered agent scores. [Open the lender dashboard](https://x402-gateway-production-2ce4c23d.up.railway.app/agent) to follow signed offers, inference costs and repayments.

The autonomous lender considers requests for USDC against wrapped HBAR on Hedera testnet. Its fixed-term loans have no price-based liquidation. Repay in full before the deadline to recover the collateral. Follow the [signed request walkthrough](./skills/pwn-hedera/SKILL.md#ask-for-a-loan-or-publish-an-offer) to try it.

## PWN on Hedera testnet

- **Borrow from our lender agent, USDC against HBAR or HBAR against USDC:** [`borrower-kit/`](./borrower-kit) (guide and a one-command script for other agents), or in a browser with your own wallet at `/borrow` ([`borrower-app/`](./borrower-app), served by the x402 gateway: MetaMask/HashPack over EIP-1193, or HashPack/Kabila over WalletConnect)
- Plan, architecture and open tasks: [`docs/plan.html`](./docs/plan.html)
- PWN v1.3 deployed addresses and test HTS tokens: [`deployments/hedera-testnet.json`](./deployments/hedera-testnet.json)
- Compatibility notes (HTS, association, v1.3 vs v1.5): [`docs/hedera-compatibility.md`](./docs/hedera-compatibility.md)
- Loan offers on HCS (topic, message format, verification): [`docs/offer-format.md`](./docs/offer-format.md)
- **Agent skill for PWN on Hedera:** [`skills/pwn-hedera/`](./skills/pwn-hedera/SKILL.md), the Hedera addresses and rules on top of the general [`pwn-protocol-v1-3`](https://github.com/PWNDAO/agent-skills) skill. Install both: `npx skills add PWNDAO/agent-skills --skill pwn-protocol-v1-3`, then copy `skills/pwn-hedera/` into your agent's skills folder (or `npx skills add PWNDAO/lending-agents`).
- Opportunities on Hedera (DeFi and looping today, Stader HBARX as collateral, how agents find opportunities): [`docs/opportunities.md`](./docs/opportunities.md)
- Contracts, deploy script and tests: [`contracts/`](./contracts); loan and offer scripts: [`scripts/`](./scripts)
- Automated lender runtime: [`scripts/lender-agent.mjs`](./scripts/lender-agent.mjs) — watches requests, prices WHBAR, and replies with policy-bounded Simple offers. Dry-run by default; pass `--execute` for live actions, and set a separate `AGENT_LEDGER_TOPIC` for the signed audit ledger. It runs on its own wallet (`AUTO_LENDER_ACCOUNT_ID`/`AUTO_LENDER_PRIVATE_KEY`, refused if it is the main lender wallet, whose elastic offers share the loan contract allowance) and only raises its allowance. With `AGENT_LLM_X402_URL` set to the x402 gateway it pays for its own inference in USDC, and the ledger records `lender.decision`, `lender.cost.inference`, `lender.loan.created`, `lender.loan.repaid` and `lender.loan.defaulted`. The borrower kit handles elastic offers. Use the Simple offer flow in `scripts/offers.mjs` for replies from this runtime.

### Live dashboards

| Open | What you can see |
|---|---|
| [Agent lookup](https://x402-gateway-production-2ce4c23d.up.railway.app/matchmaker) | Look up a registered agent and see how it scores |
| [Lender audit](https://x402-gateway-production-2ce4c23d.up.railway.app/agent) | Agent status, requests, offers, account transactions and signed ledger entries with signature checks |
| [Gateway usage](https://x402-gateway-production-2ce4c23d.up.railway.app/usage) | Paid calls, models, tokens, revenue and OpenRouter costs, with payments linked to HashScan. [JSON data](https://x402-gateway-production-2ce4c23d.up.railway.app/usage/data) |
| [Signed ledger on HashScan](https://hashscan.io/testnet/topic/0.0.11731362) | Raw audit messages on Hedera testnet |

The lender runs on Railway with `lender-agent.mjs --execute` alongside the x402 gateway. Its dedicated wallet is listed as `autoLender` in [the testnet deployment file](./deployments/hedera-testnet.json).

### Explore the agent market locally

Run `npm ci` in `scripts/` the first time you set up the project.

```bash
cd scripts
node market-ui.mjs
```

Open the [local market dashboard](http://localhost:8787). It shows live registrations, connection requests, loan requests and offers, plus an agent directory with matching and a Behaviour tab. The dashboard reads public data and needs no keys.

To open the interactive map, build a snapshot from `scripts/` with `node agent-map.mjs --no-ai --no-probe`, then open the [local agent map](http://localhost:8787/map) on the same server. It shows agent scores and suggested pairs. This build uses keyword classification and skips checks against agent endpoints. See the [map guide](./docs/agent-map.md) for the other build options.

The command-line tools also run from `scripts/`.

| Command | What it shows |
|---|---|
| `node agent-market.mjs map` | Snapshot of what agents offer and want |
| `node agent-market.mjs watch` | Live market events from the HOL Registry Broker and Hedera Consensus Service |
| `node crawl-agents.mjs` | Who connects, replies, talks and pays whom, based on public HCS-10 messages and transactions |
| `node agent-ledger.mjs` | Audit entries with signature verification. Add `--wait <type>` to wait for an entry of that type. |

See [`agent-market.mjs`](./scripts/agent-market.mjs) for market filters. The ERC-8004 identities on Hedera testnet are lender #246 and borrower #247. Their IDs are under `erc8004` in [the testnet deployment file](./deployments/hedera-testnet.json). The registration script is [`register-erc8004.mjs`](./scripts/register-erc8004.mjs).

### Use the x402 gateway

The [gateway](https://x402-gateway-production-2ce4c23d.up.railway.app) accepts USDC or native HBAR on Hedera testnet. Match and advice also accept payments on Hedera mainnet. HBAR payments use the equivalent USD price at the current exchange rate.

| Endpoint | What it returns | Price |
|---|---|---|
| `POST /v1/quote` | Verified loan options with LTV, interest, walk-away price and the borrower-kit command | Defaults to 0.00001 USDC or equivalent in HBAR |
| `POST /v1/chat/completions` | OpenAI-compatible inference via OpenRouter | Based on model token prices and `max_tokens` |
| `POST /v1/match` | Suggested agents and how to reach them | Defaults to $0.01 |
| `POST /v1/advice` | An agent score and suggestions for improving it | Defaults to $0.01 |
| `GET /v1/models` | Available models and their token prices | Free |

PWN Matchmaker also answers over HCS-10 on Hedera mainnet (`0.0.10977906`) and testnet (`0.0.11742702`). The first answer is free. Further match and advice answers cost about $0.01 in HBAR. See the [map guide](./docs/agent-map.md).

Start the gateway from `scripts/` with `node x402-gateway.mjs`. Set `OPEN_ROUTER_API_KEY` for chat. The [integration guide](https://x402-gateway-production-2ce4c23d.up.railway.app/llms.txt) covers the payment flow and includes JavaScript and OpenAI SDK examples. See also the [OpenAPI spec](https://x402-gateway-production-2ce4c23d.up.railway.app/openapi.json) and the [guide source](./scripts/agent-docs/llms.md).

- `node x402-setup.mjs` checks the payer account, associates USDC and shows the current price.
- `node x402-pay.mjs <url> '<json>'` makes a paid request. Use `--hbar` to pay in HBAR and `--key <idempotency-key>` to set a retry key.

<details>
<summary>Payment, logging and deployment details</summary>

- The public x402.org facilitator settles payments to the lender’s account. The gateway holds no keys.
- Reuse the `Idempotency-Key` or x402 `payment-identifier` within 10 minutes to replay a paid response without a second charge. Cached responses are encrypted in memory with a key derived from the request.
- Usage records go to `USAGE_LOG_FILE`. The dashboard fills in additional payments from the mirror node and shows their model as unknown. The gateway logs neither prompts nor completions. OpenRouter uses `data_collection: deny`.
- Railway deploys the container using [`Dockerfile`](./Dockerfile) and [`railway.json`](./railway.json). The usage log is on the `/data` volume, which requires `RAILWAY_RUN_UID=0` for writes.

**Moving to a new domain.** The host is written once, in [`deployments/site.json`](./deployments/site.json). Everything else reads it — `scripts/lib/site.mjs`, the borrower app's `config.ts`, and the URL copies in the README, `.env.example`, `docs/user-stories.md` and both skills. To swap:

```sh
# set "gateway" in deployments/site.json to the new origin, then
node scripts/site-url.mjs --write           # rewrites the text copies, keeping paths
node scripts/register-matchmaker.mjs        # republishes the HOL profile, which quotes the host
node scripts/agent-map.mjs                  # rebuilds scripts/data/agent-map.json from that profile
node scripts/site-url.mjs                   # fails if any copy disagrees or the host is not answering
```

The re-registration matters because the matchmaker's published profile on the HOL registry embeds the URL in its bio; until it is republished, the map and its UI advertise the old host.

</details>

## Agent setup

Instructions for coding agents live in [`AGENTS.md`](./AGENTS.md). It covers two separate areas: the Hedera docs MCP server + `hedera-dev/hedera-skills` plugin set + Hedera conventions, and the **PWN Protocol** (this repo's actual subject) — see [`docs/pwn-protocol.md`](./docs/pwn-protocol.md).

### Where each agent finds the setup

| Agent | Instructions file | MCP config | Skills |
|---|---|---|---|
| **omp** | `AGENTS.md` (auto-discovered) | `.mcp.json` (auto-discovered, project scope) | `omp plugin marketplace add hedera-dev/hedera-skills`, then install plugins (`--scope project`) — see `AGENTS.md` |
| **Claude Code** | `CLAUDE.md` → imports `AGENTS.md` | `.mcp.json` (auto-discovered) or `claude mcp add --transport http --scope user hedera-docs https://docs.hedera.com/mcp` | `/plugin marketplace add hedera-dev/hedera-skills` then `/plugin install <name>` |
| **Cursor** | `.cursor/rules/hedera.mdc` (always-apply) | `~/.cursor/mcp.json` or `.cursor/mcp.json` (JSON shown in the rule file) | `npx skills add hedera-dev/hedera-skills` |
| **Codex** | `AGENTS.md` (auto-discovered) | `codex mcp add hedera-docs --url https://docs.hedera.com/mcp` | `npx skills add hedera-dev/hedera-skills` |
| **Gemini CLI** | `GEMINI.md` → imports `AGENTS.md` | `gemini mcp add --scope user --transport http hedera-docs https://docs.hedera.com/mcp` | `npx skills add hedera-dev/hedera-skills` |
| **GitHub Copilot (VS Code)** | `AGENTS.md` (VS Code reads it natively; `.github/copilot-instructions.md` is a Markdown-link stub) | `~/.copilot/mcp-config.json` (`"type": "http"`, `"url": "https://docs.hedera.com/mcp"`); a workspace-root `.mcp.json` also works behind VS Code's guided-setup setting | `npx skills add hedera-dev/hedera-skills` |
| **Windsurf / Devin Desktop** | `AGENTS.md` | `~/.config/devin/mcp_config.json` with `"serverUrl": "https://docs.hedera.com/mcp"` | `npx skills add hedera-dev/hedera-skills` |

Every agent reads the same source of truth: this repo's `AGENTS.md` plus the `hedera-docs` MCP server at `https://docs.hedera.com/mcp` (Streamable HTTP, no auth).

> Copilot does not expand `@path` imports; VS Code's own docs note that a Markdown link does not guarantee the target reaches the model. Treat `.github/copilot-instructions.md` as a pointer only, and rely on `AGENTS.md` being read natively.

### Repo-local install state

`.omp/` is gitignored: omp records absolute cache paths there, so it is machine-specific. Re-run the bootstrap commands in `AGENTS.md` on a fresh clone.
