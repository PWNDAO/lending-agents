# UI

The lending and borrowing UI served by the x402 gateway at `/ui` (borrowing at `/ui`, lending at `/ui/#/lend`). Pick a live PWN v1.3 offer, read the
terms, sign each transaction in your own wallet, and repay from the same page. No private key ever
reaches the server: the gateway only publishes the signed offers it already verifies.

Two wallet routes:

- **Browser extension over EIP-1193** (MetaMask, or HashPack's EVM provider): ECDSA accounts only.
  Discovered with EIP-6963.
- **HashPack or Kabila over WalletConnect**, in the native `hedera` namespace: any account type,
  including ED25519 accounts and mobile wallets.

## Run it

```sh
npm ci
npm run dev        # http://localhost:5173/ui/ (proxies /ui/data to a gateway on :8402)
```

Two builds come from this app:

```sh
npm run build         # hosted: build/200.html under a /ui base path, offers from GET /ui/data
npm run build:file    # single file: build/index.html with every asset inlined, opens from disk
npm run release:file  # build:file packaged as build/release/pwn-borrow.html + .sha256, stamped with the commit
```

The gateway serves the hosted build, so run `npm run build` before starting `scripts/x402-gateway.mjs` (the
Dockerfile does it). The single file needs no backend and no install: download `pwn-borrow.html` from the latest
release (`https://github.com/PWNDAO/lending-agents/releases/latest/download/pwn-borrow.html`) and open it. It asks
the agent's gateway for verified offers and, if the gateway cannot serve them, reads the offers topic from the
mirror node and verifies each one in the browser (`src/lib/offers.ts`), with the same checks as `checkOffer` in
`scripts/lib/quote.mjs`. Hashio, the mirror node and CoinGecko all answer CORS, which is what makes that possible.

Opened from `file://`, a browser-extension wallet is only visible if the extension has "Allow access to file URLs"
on, and WalletConnect sees the origin as `null`. Serving the file over `http://localhost` (`npx serve build/release`)
avoids both.

A release asset is reproducible: kit's version name is the git commit (`vite.config.ts`), so checking out the commit
a release names and running `npm run release:file` gives the same sha256. `release:file` refuses uncommitted changes
and prints the `gh release create` command; it publishes nothing itself.

`npm run check` type-checks, `npm test` runs the encoder, planner, native-transaction and runner tests.

## Test publishing on Hedera testnet

From the repository root, build the UI against your local gateway:

```sh
(cd scripts && npm ci)
(cd borrower-app && npm ci && VITE_GATEWAY=http://127.0.0.1:8402 npm run build)
AGENT_MAP_REFRESH_MIN=0 node scripts/x402-gateway.mjs
```

Open [the lending page](http://127.0.0.1:8402/ui/#/lend). To publish, set
`OFFERS_PUBLISHER_ACCOUNT_ID` and `OFFERS_PUBLISHER_PRIVATE_KEY` in the root `.env`
before starting the gateway. Use a dedicated testnet ECDSA account with a small HBAR balance
for topic fees. The lender connects a separate wallet in the browser.

1. Publish a small offer from an ECDSA testnet wallet. Check that the offer number appears
   and that its link opens the offer. If the mirror node has yet to index the message,
   reload after 30 seconds.
2. Repeat through WalletConnect with an ED25519 testnet wallet. Confirm the
   `makeProposal` transaction, then check that the offer appears in the borrower list.
3. For a full loan test, use a second testnet wallet to take the offer and repay the loan.
   The borrower needs collateral, HBAR for fees and the interest due.

The gateway allows 10 verified requests per lender and 30 paid publishing attempts across lenders
per hour by default. On Railway, the shared counter uses the mounted volume.

## How it fits together

|File|Role|
|---|---|
|`src/lib/pwn.ts`|Offer parsing, terms, `createLOAN` encoding, `planBorrow` and `planRepay`. The chain-side port of `borrower-kit/borrow.mjs`; the loan math is imported from `scripts/lib/loan-math.mjs` so both share one copy.|
|`src/lib/chain.ts`|Reads: `getLOAN`, repayment amount, mirror-node accounts, USDC association, the borrower's loans, and transaction results.|
|`src/lib/steps.ts`|The `Step` a plan produces and the `Sender` interface both wallet routes implement.|
|`src/lib/senders/evm.ts`|EIP-1193: viem wallet client, chain switch to 296, receipt polling.|
|`src/lib/senders/walletconnect.ts`|Native Hedera transactions through a `DAppSigner`. Loaded on demand.|
|`src/lib/runner.svelte.ts`|Runs the steps in order. A step whose result is unknown stays `pending` and is never resent, so a second `createLOAN` cannot open a second loan.|

`src/lib/fixtures/golden-loans.json` records two `createLOAN` calls that `borrower-kit` actually sent
(loans #8 and #9, with their Hedera Consensus Service (HCS) offers). The tests assert that the encoder reproduces both byte for
byte, so a refactor that changes the calldata fails before it reaches a wallet.

## Notes

- Only the `dist/lib/dapp` and `dist/lib/shared` entry points of `@hashgraph/hedera-wallet-connect` are
  imported. The package root and `dist/reown` pull in `ethers` and AppKit, which this app does not use.
- `@hiero-ledger/sdk` is pinned to the version `hedera-wallet-connect` 2.1.3 expects: its `DAppSigner`
  builds the SDK's `Transaction` objects.
- USDC is a Hedera Token Service (HTS) token, so its allowance is a native `AccountAllowanceApproveTransaction`; WHBAR is an
  ERC-20 contract, so its allowance is an ERC-20 `approve` call.
