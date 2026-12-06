// What an account holds of the assets PWN offers on Hedera testnet use, and the largest offer it could back.
//
//   node balances.mjs 0.0.12345            # or an EVM address 0x…
//   node balances.mjs 0.0.12345 --json
//
// Read-only, from the public mirror node: no key and no wallet. Run it before lend-link.mjs to size --limit.
import { HBAR_FEE_RESERVE, fmt, lendCapacity, readBalances } from "./lib/wallet-balances.mjs";

const [who, ...rest] = process.argv.slice(2);
if (!who) {
	console.error("usage: node balances.mjs <0.0.N | 0xEVM> [--json]");
	process.exit(1);
}

const b = await readBalances(who);
const usdcCap = lendCapacity(b, "USDC");
const hbarCap = lendCapacity(b, "HBAR");

if (rest.includes("--json")) {
	console.log(
		JSON.stringify(
			{
				account: b.account,
				evm: b.evm,
				keyType: b.keyType,
				hbar: fmt(b.tinybars, 8),
				whbar: fmt(b.whbar, 8),
				usdc: { associated: b.usdc.associated, balance: fmt(b.usdc.balance, 6) },
				canLend: { USDC: fmt(usdcCap.max, 6), HBAR: fmt(hbarCap.max, 8) }
			},
			null,
			2
		)
	);
} else {
	console.log(`${b.account}  ${b.evm}  key ${b.keyType ?? "unknown"}`);
	console.log(`  HBAR   ${fmt(b.tinybars, 8)}`);
	console.log(`  WHBAR  ${fmt(b.whbar, 8)}`);
	console.log(`  USDC   ${b.usdc.associated ? fmt(b.usdc.balance, 6) : "not associated"}`);
	console.log(`can back an offer of at most:`);
	console.log(`  USDC   ${fmt(usdcCap.max, 6)}${usdcCap.note ? `  (${usdcCap.note})` : ""}`);
	console.log(`  HBAR   ${fmt(hbarCap.max, 8)}  (WHBAR + HBAR above a ${fmt(HBAR_FEE_RESERVE, 8)} HBAR fee reserve)`);
	if (b.keyType === "ED25519") console.log(`ED25519 key: the page records the offer on-chain (makeProposal) instead of signing it.`);
}
