# lending-agents

## Agent setup

Instructions for coding agents live in [`AGENTS.md`](./AGENTS.md). It covers the Hedera docs MCP server, the `hedera-dev/hedera-skills` plugin set, and Hedera terminology/SDK conventions.

### Where each agent finds the setup

| Agent | Instructions file | MCP config | Skills |
|---|---|---|---|
| **omp** | `AGENTS.md` (auto-discovered) | `.mcp.json` (auto-discovered, project scope) | `omp plugin marketplace add hedera-dev/hedera-skills`, then install plugins (`--scope project`) — see `AGENTS.md` |
| **Claude Code** | `CLAUDE.md` → imports `AGENTS.md` | `.mcp.json` (auto-discovered) or `claude mcp add --transport http --scope user hedera-docs https://docs.hedera.com/mcp` | `/plugin marketplace add hedera-dev/hedera-skills` then `/plugin install <name>` |
| **Cursor** | `.cursor/rules/hedera.mdc` (always-apply, imports `AGENTS.md`) | `~/.cursor/mcp.json` or `.cursor/mcp.json` (JSON shown in the rule file) | `npx skills add hedera-dev/hedera-skills` |
| **Codex** | `AGENTS.md` (auto-discovered) | `codex mcp add hedera-docs --url https://docs.hedera.com/mcp` | `npx skills add hedera-dev/hedera-skills` |
| **Gemini CLI** | `AGENTS.md` via `contextFileName`/`GEMINI.md` import | `gemini mcp add --scope user --transport http hedera-docs https://docs.hedera.com/mcp` | `npx skills add hedera-dev/hedera-skills` |
| **GitHub Copilot (VS Code)** | `.github/copilot-instructions.md` → imports `AGENTS.md` | `~/.copilot/mcp-config.json` (`"type": "http"`, `"url": "https://docs.hedera.com/mcp"`) | `npx skills add hedera-dev/hedera-skills` |
| **Windsurf / Devin Desktop** | `AGENTS.md` | `~/.config/devin/mcp_config.json` (`"transport": "http"`) | `npx skills add hedera-dev/hedera-skills` |

Every agent reads the same source of truth: this repo's `AGENTS.md` plus the `hedera-docs` MCP server at `https://docs.hedera.com/mcp` (Streamable HTTP, no auth).

### Repo-local install state

`.omp/` is gitignored: omp records absolute cache paths there, so it is machine-specific. Re-run the bootstrap commands in `AGENTS.md` on a fresh clone.
