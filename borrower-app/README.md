# borrower-app

The borrower web app served by the x402 gateway at `/borrow`. Pick a live PWN v1.3 offer, read the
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
npm run dev        # http://localhost:5173/borrow/ (proxies /borrow/data to a gateway on :8402)
```

Two builds come from this app:

```sh
npm run build        # hosted: build/200.html under a /borrow base path, offers from GET /borrow/data
npm run build:local  # standalone: build/index.html, offers read from HCS and verified in the browser
```

The gateway serves the hosted build, so run `npm run build` before starting `scripts/x402-gateway.mjs`. The
local build needs no backend: serve the folder (`npx serve -s build`) or host it anywhere. It reads offers
straight from the mirror node and verifies each one in the browser (`src/lib/offers.ts`), with the same checks
as `checkOffer` in `scripts/lib/quote.mjs`. Hashio, the mirror node and CoinGecko all answer CORS, which is
what makes that possible. `file://` does not work: the fallback page loads its assets from `/`.

`npm run check` type-checks, `npm test` runs the encoder, planner, native-transaction and runner tests.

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
(loans #8 and #9, with their HCS offers). The tests assert that the encoder reproduces both byte for
byte, so a refactor that changes the calldata fails before it reaches a wallet.

## Notes

- Only the `dist/lib/dapp` and `dist/lib/shared` entry points of `@hashgraph/hedera-wallet-connect` are
  imported. The package root and `dist/reown` pull in `ethers` and AppKit, which this app does not use.
- `@hiero-ledger/sdk` is pinned to the version `hedera-wallet-connect` 2.1.3 expects: its `DAppSigner`
  builds the SDK's `Transaction` objects.
- USDC is an HTS token, so its allowance is a native `AccountAllowanceApproveTransaction`; WHBAR is an
  ERC-20 contract, so its allowance is an ERC-20 `approve` call.
