// What a Hedera account holds of the assets a PWN offer on testnet can use (HBAR, WHBAR, USDC), and how much of each
// it could lend. Read from the public mirror node, so no key, RPC or wallet connection is needed.
//
// lendCapacity applies the same rule as planLend in borrower-app/src/lib/lend.ts, the check behind the lend page's
// "You can back X but the offer promises Y". An agent that sizes the offer with it before building the link
// hands the human terms the page will accept, instead of a form that opens disabled.

import fs from "fs";

const DEPLOY = JSON.parse(fs.readFileSync(new URL("../../deployments/hedera-testnet.json", import.meta.url)));
export const USDC = DEPLOY.testTokens.USDC; // HTS, 6 decimals
export const WHBAR = DEPLOY.testTokens.WHBAR; // ERC-20, 8 decimals
export const MIRROR = process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";

/** borrower-app/src/lib/config.ts HBAR_FEE_RESERVE: 5 HBAR kept back for fees when HBAR is wrapped to lend. */
export const HBAR_FEE_RESERVE = 500_000_000n;

const BALANCE_OF = "0x70a08231";

/** A base-unit bigint as a plain decimal string: 499993n, 6 -> "0.499993". */
export const fmt = (v, decimals) => {
	const neg = v < 0n;
	const s = (neg ? -v : v).toString().padStart(decimals + 1, "0");
	const whole = s.slice(0, s.length - decimals);
	const frac = s.slice(s.length - decimals).replace(/0+$/, "");
	return (neg ? "-" : "") + whole + (frac ? `.${frac}` : "");
};

/** A decimal string as base units, truncating extra digits: ("0.5", 6) -> 500000n. */
export const units = (s, decimals) => {
	const [w, f = ""] = String(s).split(".");
	return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
};

/**
 * The largest total limit the account can back when lending `credit`, in credit units.
 * USDC: the USDC balance, and only once USDC is associated. HBAR (lent as WHBAR): WHBAR already held, plus HBAR
 * that can be wrapped while keeping HBAR_FEE_RESERVE for fees.
 * @param {{ tinybars: bigint, usdc: { associated: boolean, balance: bigint }, whbar: bigint }} b
 * @param {"USDC" | "HBAR"} credit
 * @returns {{ max: bigint, decimals: number, note?: string }}
 */
export function lendCapacity(b, credit) {
	if (credit === "USDC") {
		if (!b.usdc.associated)
			return { max: 0n, decimals: USDC.decimals, note: "USDC is not associated with this account, so it can hold none" };
		return { max: b.usdc.balance, decimals: USDC.decimals };
	}
	const wrappable = b.tinybars > HBAR_FEE_RESERVE ? b.tinybars - HBAR_FEE_RESERVE : 0n;
	return { max: b.whbar + wrappable, decimals: WHBAR.decimals };
}

/** The page's verdict for a limit, or null when the account can back it. */
export function backingProblem(b, credit, limit) {
	const { max, decimals, note } = lendCapacity(b, credit);
	if (units(limit, decimals) <= max) return null;
	return (
		`this account can back at most ${fmt(max, decimals)} ${credit} but the offer promises ${limit}` +
		(note ? ` (${note})` : "") +
		(credit === "HBAR" ? ` (WHBAR held plus HBAR above a ${fmt(HBAR_FEE_RESERVE, 8)} HBAR fee reserve)` : "") +
		`. Lower --limit to ${fmt(max, decimals)} or less, or fund the account.`
	);
}

async function get(path) {
	const r = await fetch(`${MIRROR}${path}`);
	if (!r.ok) throw new Error(`mirror node ${r.status} for ${path}`);
	return r.json();
}

/** The account's EVM address: its alias if it has one, else the long-zero address derived from 0.0.N. */
const evmOf = (acct) =>
	acct.evm_address && acct.evm_address !== "0x"
		? acct.evm_address
		: "0x" + BigInt(acct.account.split(".")[2]).toString(16).padStart(40, "0");

/**
 * @param {string} who Hedera account id (0.0.N) or EVM address (0x…)
 */
export async function readBalances(who) {
	const acct = await get(`/api/v1/accounts/${encodeURIComponent(who)}?transactions=false`);
	const evm = evmOf(acct);
	const [rel, call] = await Promise.all([
		get(`/api/v1/accounts/${acct.account}/tokens?token.id=${USDC.tokenId}`),
		fetch(`${MIRROR}/api/v1/contracts/call`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ to: WHBAR.address, data: BALANCE_OF + evm.slice(2).toLowerCase().padStart(64, "0"), block: "latest" })
		}).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`mirror contracts/call ${r.status}`))))
	]);
	const usdcRow = rel.tokens?.find((t) => t.token_id === USDC.tokenId);
	return {
		account: acct.account,
		evm,
		keyType: acct.key?._type ?? null, // ECDSA_SECP256K1 signs offers; ED25519 records them on-chain instead
		tinybars: BigInt(acct.balance?.balance ?? 0),
		usdc: { associated: !!usdcRow, balance: BigInt(usdcRow?.balance ?? 0) },
		whbar: BigInt(call.result && call.result !== "0x" ? call.result : 0)
	};
}
