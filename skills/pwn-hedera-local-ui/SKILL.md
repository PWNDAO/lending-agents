---
name: pwn-hedera-local-ui
description: Build a self-contained PWN borrowing UI on the user's own machine from the PWNDAO/lending-agents borrower app, restyle it, and open it in a browser with no server and no private key on any host. Use when a user wants to borrow on Hedera testnet through a UI they can restyle and run locally, when an agent must hand a human a reviewable loan without operating a backend, or when someone wants the borrower app built as static files they own.
license: MIT
compatibility: Needs Node.js 22 and git. The build reads Hedera testnet over HTTPS (Hashio JSON-RPC, mirror node, CoinGecko); no API key and no backend. Wallet connection uses the user's browser extension or a WalletConnect project ID.
metadata:
  protocol-version: "1.3"
  chain-id: "296"
  source-repo: PWNDAO/lending-agents
---

# PWN borrowing UI, built on the user's device

The borrower app in `borrower-app/` is a SvelteKit single-page app. Two builds come from it:

|Command|What it produces|Where it runs|
|---|---|---|
|`npm run build`|`build/200.html` with `/borrow` base paths|Served by the x402 gateway at `/borrow`|
|`npm run build:local`|`build/index.html` with no base path|Any static host or local static server — not `file://`|

Both builds read offers from the agent, and fall back to the topic themselves if it cannot serve them.

Neither build has **any backend of its own**: the page asks the agent's gateway for its verified offers and, if that fails, reads the offers topic from the mirror node and repeats every check itself (`getProposalHash`, signature recovery, nonce, remaining credit, lender balance and allowance). Everything it talks to answers CORS: Hashio, the mirror node, CoinGecko. Nothing on the server ever sees a key. `VITE_GATEWAY` points a session at a different gateway, e.g. `VITE_GATEWAY=http://localhost:8402` for one running locally.

## Build it for the user

```sh
git clone --depth 1 https://github.com/PWNDAO/lending-agents
cd lending-agents/borrower-app
npm ci
npm run build:local          # → borrower-app/build/
```

Hand them `borrower-app/build/`. They open `index.html` through any static server (`npx serve -s build`) or host the folder anywhere. Three notes to pass on:

- `file://` will not work: the fallback page loads its assets from `/`, which on a local file resolves to the filesystem root. Serve the folder (`npx serve -s build`) or host it; a static host needs no special config.
- The wallet still needs the user's approval for every transaction. The page only builds the calldata.
- A wallet needs a Hedera account (funded with testnet HBAR) for the flow to work; the page says so and links the faucet.
- If the agent's deployed gateway does not serve `/borrow/data` yet, the page falls back to the topic automatically. That is expected, not an error — but it means a few dozen JSON-RPC reads per page load instead of one request.

## Let the user restyle it

The design lives in two places, so a user can change the look without touching logic:

1. **Tokens and component classes** — the top of `src/app.css`, before the `App` banner. Colors (`--color-accent`, the neutral ramp), fonts (`--font-heading`, `--font-body`), spacing and radii. Changing the accent and the font pair restyles the whole app.
2. **Page structure** — `src/routes/**/+page.svelte`, each with a scoped `<style>` block. The shared pieces are in `src/lib/ui/` (`Sheet.svelte` bottom sheet, `Rows.svelte` key/value list, `Problem.svelte` error, `Corners.svelte` registration marks).

Keep three things intact when restyling, because they are the safety contract, not decoration:

- Every amount stays in human units with its token symbol.
- The step list (`src/lib/StepList.svelte`) keeps showing each transaction and its HashScan link.
- The run never silently retries a step whose result is unknown (`src/lib/runner.svelte.ts`); a `pending` step stays pending.

After a restyle, `npm run check && npm test && npm run build:local` must pass. The tests pin the `createLOAN` encoder to two real on-chain loans and map every step to its native transaction, so they catch a restyle that breaks the flow.

## What the local build trusts

Nothing it did not verify. `src/lib/offers.ts` re-implements the gateway's `checkOffer`: proposal hash, proposer signature, nonce usability, remaining credit, and the lender's balance and allowance. An offer that fails any check is not listed. If you change the verification, change both — `scripts/lib/quote.mjs` is the reference.

## Related

The agent-facing side (scripts, x402, the lender loop) is the `pwn-hedera` skill. This one is the human-facing UI. Protocol semantics are in `pwn-protocol-v1-3`.
