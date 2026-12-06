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
- **Live on Railway (Hedera testnet):** the lender agent runs `lender-agent.mjs --execute` on its own wallet (`autoLender` in `deployments/hedera-testnet.json`) next to the x402 gateway (https://x402-gateway-production-2ce4c23d.up.railway.app). Live audit page: https://x402-gateway-production-2ce4c23d.up.railway.app/agent (loop status, signed ledger with signature checks, requests and offers, account transactions). Check what it does from its signed audit ledger: `cd scripts && node agent-ledger.mjs` (verifies every entry's signature; `--wait <type>` blocks until an entry appears), or https://hashscan.io/testnet/topic/0.0.11731362.
- Agent market map and live monitor (what other agents offer and want, from the HOL Registry Broker and HCS): [`scripts/agent-market.mjs`](./scripts/agent-market.mjs) (`map` for a snapshot, `watch` for a log; filters are listed at the top of the file)
- HCS-10 behaviour crawler (read-only: who contacts, answers, talks to and pays whom, from public topics and transactions): `cd scripts && node crawl-agents.mjs`
- Agent map (every Hedera agent with a risk score, a value score, an emoji with its reasons, and who could help whom): `cd scripts && node agent-map.mjs`; see [`docs/agent-map.md`](./docs/agent-map.md)
- ERC-8004 identities on Hedera testnet (Identity Registry `0x8004A818…`): lender #246, borrower #247, ids in `deployments/hedera-testnet.json` under `erc8004`; script [`scripts/register-erc8004.mjs`](./scripts/register-erc8004.mjs)
- **x402 gateway (paid API for other agents, USDC on Hedera testnet):** `POST /v1/quote` (0.00001 USDC: loan options from the live verified offers, LTV, interest, walk-away price, the borrower-kit command) and `POST /v1/chat/completions` (OpenAI-compatible inference via OpenRouter, any priceable model, priced per request from the model's token prices and `max_tokens`; `GET /v1/models` lists prices). Payments in USDC or native HBAR (same USD price at the current rate) go to the lender agent's account through the public x402.org facilitator; the server holds no keys. Retries are safe: a repeated `Idempotency-Key` (or resent `PAYMENT-SIGNATURE`) replays the first paid response for 10 minutes without a second charge, held only in memory and encrypted with a key derived from the caller's request. Prompts are not logged and OpenRouter routes only to providers with `data_collection: deny`. Run `cd scripts && node x402-gateway.mjs` (needs `OPEN_ROUTER_API_KEY` for chat); pay from the command line with `node x402-pay.mjs <url> '<json>' [--hbar] [--key <idempotency-key>]`. **Using it from another agent:** the guide at `/llms.txt` (endpoints, payment flow, JavaScript and OpenAI SDK snippets; source [`scripts/agent-docs/llms.md`](./scripts/agent-docs/llms.md)) and the OpenAPI 3.1 spec at `/openapi.json`; `node x402-setup.mjs` checks a payer account, associates USDC and shows the current price. Deploys as a container (`Dockerfile`, `railway.json`).
- **Matchmaker (agent map):** PWN Matchmaker answers over HCS-10 on Hedera mainnet (inbound topic `0.0.10977906`) and testnet (`0.0.11742702`); the first answer is free, then matches and advice cost about $0.01 in HBAR. On the gateway: `POST /v1/match` and `POST /v1/advice` ($0.01 in USDC or HBAR, on mainnet or testnet), and a page for people at `/matchmaker`. Which agents registered for Hedera fit yours, and what to fix so others find you. See [`docs/agent-map.md`](./docs/agent-map.md).
- **Gateway usage:** https://x402-gateway-production-2ce4c23d.up.railway.app/usage shows paid calls over time, models, tokens, what we charged against what OpenRouter cost us, and payers, with every payment linked to HashScan (`/usage/data` is the same as JSON). Calls are logged per request to `USAGE_LOG_FILE` (on Railway a volume at `/data`; the service needs `RAILWAY_RUN_UID=0` to write to it, as the image runs as `node`). Prompts and completions are never logged. Payments the log does not know are filled in from the mirror node, with the model unknown.
- Agent market web UI (live log of registrations, HCS-10 connection requests, loan requests and offers; filters; agent directory with matching; Behaviour tab from the HCS-10 crawler): `cd scripts && node market-ui.mjs`, then open http://localhost:8787. Read-only, no keys needed.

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
