---
name: pwn-hedera-local-ui
description: Give a user a self-contained PWN borrowing UI — the released single HTML file, or one built and restyled on their own machine from the PWNDAO/lending-agents borrower app — that opens in a browser with no server and no private key on any host. Use when a user wants to borrow on Hedera testnet through a UI they can restyle and run locally, when an agent must hand a human a reviewable loan without operating a backend, or when someone wants the borrower app built as static files they own.
license: MIT
compatibility: The released file needs only a browser. Building it needs Node.js 22 and git. The build reads Hedera testnet over HTTPS (Hashio JSON-RPC, mirror node, CoinGecko); no API key and no backend. Wallet connection uses the user's browser extension or a WalletConnect project ID.
metadata:
  protocol-version: "1.3"
  chain-id: "296"
  source-repo: PWNDAO/lending-agents
---

# PWN borrowing UI, built on the user's device

The borrower app in `borrower-app/` is a SvelteKit single-page app. It ships three ways:

|How|What it is|Where it runs|
|---|---|---|
|Release asset `pwn-borrow.html`|One HTML file, every asset inlined|Opened from disk, or any static server|
|`npm run build:file`|The same file, built from source as `build/index.html`|Same|
|`npm run build`|`build/200.html` with `/ui` base paths|Served by the x402 gateway at `<gateway>/ui` (borrowing at `/ui`, lending at `/ui/#/lend`)|

None of them has **any backend of its own**: the page asks the agent's gateway for its verified offers and, if that fails, reads the offers topic from the mirror node and repeats every check itself (`getProposalHash`, signature recovery, nonce, remaining credit, lender balance and allowance). Everything it talks to answers CORS: Hashio, the mirror node, CoinGecko. Nothing on the server ever sees a key. `VITE_GATEWAY` points a build at a different gateway, e.g. `VITE_GATEWAY=http://localhost:8402` for one running locally.

**The deployed gateway** — the default the page calls when `VITE_GATEWAY` is unset — is `gateway` in [`deployments/site.json`](https://github.com/PWNDAO/lending-agents/blob/main/deployments/site.json). It serves the built app at `<gateway>/ui` and its data at `<gateway>/ui/data`. Read it from that file rather than from memory; the host can change, and `node scripts/site-url.mjs` checks that every tracked copy of the URL agrees with it.

## Give it to the user

Unless they want to restyle it, hand them the released file. No clone, no install:

```sh
curl -LO https://github.com/PWNDAO/lending-agents/releases/latest/download/pwn-borrow.html
curl -LO https://github.com/PWNDAO/lending-agents/releases/latest/download/pwn-borrow.html.sha256
shasum -a 256 -c pwn-borrow.html.sha256
```

To link straight to an offer with an amount filled in, append the route: `pwn-borrow.html#/offer/24?amount=0.5`.

To build it instead (needed after a restyle):

```sh
git clone --depth 1 https://github.com/PWNDAO/lending-agents
cd lending-agents/borrower-app
npm ci
npm run build:file           # → borrower-app/build/index.html
```

Notes to pass on:

- **Serve it over localhost if the wallet does not appear.** From `file://`, a browser-extension wallet is only visible if the extension has "Allow access to file URLs" on (chrome://extensions → the wallet → Details), and WalletConnect sees the origin as `null`. `npx serve .` in the file's folder, then open `http://localhost:3000/pwn-borrow.html`, avoids both.
- **Pick the wallet row that matches the account.** "Browser wallet · EVM" needs an ECDSA account; HashPack refuses an ED25519 one with "Only ECDSA accounts are able to use this dapp". "Hedera wallet · WalletConnect" takes any account type.
- The wallet still needs the user's approval for every transaction. The page only builds the calldata.
- A wallet needs a Hedera account (funded with testnet HBAR) for the flow to work; the page says so and links the faucet.
- If the agent's deployed gateway does not serve `/ui/data`, the page falls back to the topic automatically. That is expected, not an error — but it means a few dozen JSON-RPC reads per page load instead of one request.

## Let the user restyle it

The design lives in two places, so a user can change the look without touching logic:

1. **Tokens and component classes** — the top of `src/app.css`, before the `App` banner. Colors (`--color-accent`, the neutral ramp), fonts (`--font-heading`, `--font-body`), spacing and radii. Changing the accent and the font pair restyles the whole app.
2. **Page structure** — `src/routes/**/+page.svelte`, each with a scoped `<style>` block. The shared pieces are in `src/lib/ui/` (`Sheet.svelte` bottom sheet, `Rows.svelte` key/value list, `Problem.svelte` error, `Corners.svelte` registration marks).

Keep three things intact when restyling, because they are the safety contract, not decoration:

- Every amount stays in human units with its token symbol.
- The step list (`src/lib/StepList.svelte`) keeps showing each transaction and its HashScan link.
- The run never silently retries a step whose result is unknown (`src/lib/runner.svelte.ts`); a `pending` step stays pending.

After a restyle, `npm run check && npm test && npm run build:file` must pass. The tests pin the `createLOAN` encoder to two real on-chain loans and map every step to its native transaction, so they catch a restyle that breaks the flow.

## What the page trusts

The agent's gateway, when it answers: it lists only offers that pass `checkOffer` in `scripts/lib/quote.mjs`, and the page does not re-check them. When the gateway does not answer, nothing it did not verify: `src/lib/offers.ts` re-implements `checkOffer` (proposal hash, proposer signature, nonce usability, remaining credit, the lender's balance and allowance), and an offer that fails any check is not listed. If you change the verification, change both — `quote.mjs` is the reference.

## Related

The agent-facing side (scripts, x402, the lender loop) is the `pwn-hedera` skill. This one is the human-facing UI. Protocol semantics are in `pwn-protocol-v1-3`.
