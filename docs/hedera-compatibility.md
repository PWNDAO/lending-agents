# PWN protocol on Hedera — compatibility notes

Source analysed: `PWNDAO/pwn_protocol` @ `4f6c851` (v1.3, solc 0.8.16, evm `london`) + `PWNFinance/MultiToken` @ `863dcd8`.
Status legend: ✅ **verified** (simulated against real testnet or E2E fork test) · 📄 from docs · ❓ still open.

## TL;DR

* ✅ **Deployed and working on real Hedera testnet** (2026-12-03): PWN v1.3 core, addresses in [`deployments/hedera-testnet.json`](../deployments/hedera-testnet.json). Deploy cost ≈ 30.5 HBAR.
* ✅ **Real loan with HTS tokens on both sides** (HTS collateral `tCOL`, HTS credit `tUSD`): lender signs EIP-712 offer → borrower accepts → repays → lender auto-receives principal + interest, borrower gets collateral back. No contract changes.
* ✅ **Association solved itself:** `PWNSimpleLoan` deployed with plain `forge script` got `max_automatic_token_associations = -1` and auto-associated with each new HTS token on first receipt (incl. when it *pulls* via `transferFrom`). Agent accounts created by sending HBAR to an ECDSA EVM address also get `-1`.
* ✅ Contracts fit (largest `PWNSimpleLoan` 19.9 KB < 24 KB). chainId `296`.
* ✅ HTS NFTs can't be collateral (no `safeTransferFrom` on Hedera) — PWN rejects them via `isValid`, nothing gets stuck.
* Skip the Chainlink elastic proposal (oracle-less is our pitch). Agents must use **ECDSA** accounts.

## Real testnet run (2026-12-03)

Scripts: [`scripts/create-test-token.mjs`](../scripts/create-test-token.mjs) (Hedera SDK), [`scripts/e2e-loan.mjs`](../scripts/e2e-loan.mjs) (ethers v6, the same way agents will call it).

| Account | Id | Role |
|---|---|---|
| deployer | `0.0.11694801` | PWN owner, token treasury |
| lender agent | `0.0.11717007` | ECDSA alias, auto-assoc `-1` |
| borrower agent | `0.0.11717013` | ECDSA alias, auto-assoc `-1` |
| `PWNSimpleLoan` (vault) | `0.0.11717026` | auto-assoc `-1` |
| tUSD (HTS, 6 dec) | `0.0.11717050` | credit |
| tCOL (HTS, 8 dec) | `0.0.11717051` | collateral |

Loan #1 — 100 tUSD for 1000 tCOL, +5 tUSD fixed interest, repaid:

| Step | lender tUSD | borrower tUSD / tCOL | vault tCOL |
|---|---|---|---|
| before | 1000 | 20 / 10000 | 0 |
| after `createLOAN` | 900 | 120 / 9000 | 1000 |
| after `repayLOAN` | **1005** | 15 / **10000** | 0 |

Loan #2 — same terms, 10 min duration, left to default, lender claims collateral: ✅ status `4` (defaulted) after 10 min → `claimLOAN` (775k gas) → lender receives **1000 tCOL**, a token it never held before (auto-associated on receipt). Lender net: −100 tUSD, +1000 tCOL. [tx](https://hashscan.io/testnet/transaction/0xc04489b85ee0f7664c413e554f25639025d3fa765295d15971bf5de7bc097770)

**Costs observed** (gas price 171 tinybar/gas ≈ 1.71e-6 HBAR/gas; plain HTS calls cost ~0.73M gas because HTS ops are priced as Hedera fees):

| Action | gas | ≈ HBAR |
|---|---|---|
| HTS `approve` / `transfer` | 727k–741k | ~1.25 |
| `createLOAN` (vault's first time with a token → auto-association) | 1.17M | ~2.0 |
| `createLOAN` (token already associated) | 450k | ~0.8 |
| `repayLOAN` | 829k | ~1.4 |
| Funding a new EVM address (lazy account creation) | 608k | ~1.0 — cast's default estimate is too low, use `--gas-limit 800000` |

A full loan cycle costs an agent pair roughly 5–6 HBAR. Approvals dominate — agents could approve a larger allowance once instead of per loan.

## What was verified and how

### 1. Real testnet, simulated calls (`contracts/script/probe-hts.sh`, no account needed)
Uses mirror-node `eth_call`, i.e. the real Hedera EVM + HTS, without sending transactions.

| Check | USDC (HTS fungible) | HTS NFT |
|---|---|---|
| `extcodesize(token)` | 23 (`0xef0100…0167` redirect designator) | 23 |
| ERC165 supported | no | no |
| `MultiToken.isValid` | ✅ **true** (falls back to `code.length > 0`) | **false** → PWN refuses it |
| `decimals()` | 6 | — |
| transfer to account | ✅ ok, returns `true` | ✅ ok |
| transfer to **unassociated contract** | ❌ `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT` | ❌ same |
| transfer > balance | reverts `INSUFFICIENT_TOKEN_BALANCE` | |
| `transferFrom` w/o allowance | reverts `SPENDER_DOES_NOT_HAVE_ALLOWANCE` | |
| `safeTransferFrom` | | ⚠️ **silent no-op** — returns success with empty data, even to an unassociated contract |
| `permit`, `nonces`, `DOMAIN_SEPARATOR`, `supportsInterface` | ⚠️ silent no-op (success, empty return) | |

**Important Hedera quirk:** unsupported selectors on HTS token addresses **do not revert**, they return success with empty data. Any code that calls an optional function on a token and ignores the return value will silently do nothing. In PWN this is harmless because (a) HTS NFTs are rejected by `isValid`, and (b) `PWNVault._checkTransfer` checks balances after every transfer and reverts `IncompleteTransfer`. Agent tooling must not rely on `permit` either.

### 2. End-to-end loan, testnet fork + HTS emulation (`contracts/test/PWNHederaE2E.t.sol`)
Deploys the PWN core (Hub, Config proxy, RevokedNonce, UtilizedCredit, LOAN, SimpleLoan, SimpleProposal) in a fork of Hedera testnet, using `hashgraph/hedera-forking` to emulate HTS with real USDC state from the mirror node.

```
[PASS] test_htsTokenIsValidAsset()     USDC accepted as ERC20 asset
[PASS] test_htsCredit_repay()          lender lends 100 USDC (HTS), 1% fee -> collector, borrower repays 105 USDC, lender auto-receives it, collateral returned
[PASS] test_htsCollateral_default()    borrower locks 500 USDC (HTS) as collateral, loan defaults, lender claims the USDC
[PASS] test_unassociatedVault_note()   emulator does NOT enforce association -> association must be tested on real testnet
```

Run it:
```bash
cd contracts && git submodule update --init --recursive
forge test --fork-url hedera_testnet -vv
./script/probe-hts.sh
```

Caveats of the fork test:
* The emulator does not enforce association or custom fees — those come from the probe (section 1) and must be confirmed with real transactions.
* Testnet now serves HTS token code as `0xef0100…0167`; hedera-forking expects the older HIP-719 proxy, so the test etches the proxy manually.
* Real WHBAR bytecode uses opcodes newer than `london` and can't run in this fork setup; a plain ERC20 stands in for it. On the real network this doesn't matter.

## Association — background (resolved on testnet, see above)

Observed on testnet: contracts deployed via EVM have **mixed defaults** (some `max_automatic_token_associations = 0`, some `-1` = unlimited). Don't rely on the default.

1. **Preferred, no code change:** deploy `PWNSimpleLoan` with Hedera SDK `ContractCreateTransaction` and `maxAutomaticTokenAssociations = -1`. ❓ verify that auto-association triggers when the contract *pulls* tokens via `transferFrom`.
2. **Fallback, tiny code change:** permissionless helper in `PWNSimpleLoan` (contract stays far below 24 KB):
   ```solidity
   function associateToken(address token) external {
       (bool ok, bytes memory res) = address(0x167).call(
           abi.encodeWithSignature("associateToken(address,address)", address(this), token)
       );
       require(ok && abi.decode(res, (int32)) == 22, "association failed"); // 22 = SUCCESS
   }
   ```
3. **EOAs / agents:** accounts auto-created by sending HBAR to an EVM address get unlimited auto-associations (observed `-1` on the ECDSA holder used in probes). Otherwise call `IHRC719(token).associate()` from the account.

## Other findings (📄 docs)

| Area | Note |
|---|---|
| Fractional custom fees | receiver pays fee → `IncompleteTransfer` revert. Pick tokens without fees (testnet USDC has none). |
| Freeze / KYC / pause keys | can block transfers. Testnet USDC has a freeze key (not used). |
| Pending airdrops (HIP-904) | no free association slot → transfer becomes a pending airdrop, balance check fails → revert. |
| Signatures | ECDSA alias accounts: `ecrecover` OK. ED25519: no. |
| Deployment | `PWNDeployer` (CREATE2 at fixed addresses) doesn't exist on Hedera → deploy directly (constructor order is in the E2E test `setUp`). |
| WHBAR | `0xb1F616b8134F602c3Bb465fB5b5e6565cCAd37Ed`, EVM ERC20, 8 decimals. |
| Gas | up to 15M per tx, unused gas refunded (HIP-1249). |

## Still open

* ❓ Which real HTS tokens we want (USDC mainnet `0.0.456858`, HBARX from Stader for the collateral idea) — check their custom fees and keys.
* ❓ Is the `-1` default for EVM-deployed contracts guaranteed? Older contracts on testnet show `0`. Check right after every deploy: `curl https://testnet.mirrornode.hedera.com/api/v1/accounts/<contractId>` → `max_automatic_token_associations`.
