// The rules a loan offer's terms must satisfy, shared by the browser page and the link builder.
//
// Pure and dependency-free, like loan-math.mjs and proposal-712.mjs, so both trees import the same file: the page
// (borrower-app/src/lib/lend.ts) and the agent-facing builder (scripts/lib/lend-link.mjs). Two copies of these rules
// had already drifted, which is how a link could be generated for terms the page would refuse.
//
// MIN_TERM_SEC and MAX_APR_PERCENT mirror the contract's own constants. They are not re-read from chain at runtime
// (a browser page should not need two extra eth_calls to draw a form), but scripts/test/proposal-712.test.mjs reads
// them off the deployed PWNSimpleLoan and fails if these copies are stale, so a redeploy is flagged.

/** PWNSimpleLoan.MIN_LOAN_DURATION on testnet. A redeploy that changes it fails the parity test. */
export const MIN_TERM_SEC = 600;

/** PWNSimpleLoan.MAX_ACCRUING_INTEREST_APR / 100, as a percentage: the contract stores 2 decimals (16000000 = 160000%). */
export const MAX_APR_PERCENT = 160_000;

/** Shortest acceptance window for an offer, so it is not already expiring when it is published. */
export const MIN_VALID_SEC = 60;

/**
 * Longest term. PWN reads durationOrDate (uint32) as a duration only up to 1e9 seconds; above that it is a unix
 * timestamp, so 12,000 days would become a default date in 2002 and every createLOAN would revert DefaultDateInPast.
 */
export const MAX_TERM_SEC = 1_000_000_000;

/** Token decimals as the offer stores them: credit and limit in the credit token, the rate in the collateral token. */
export const DECIMALS = { USDC: 6, HBAR: 8 };

/** The contract stores APR with 2 decimals (accruingInterestAPR = percent * 100). */
const APR_DECIMALS = 2;

/** @param {string} raw */
const fractionDigits = (raw) => (String(raw).split('.')[1] ?? '').length;

const DECIMAL = /^\d+(\.\d+)?$/;

/**
 * A decimal input as a number, or a message. `Number('')` and `Number('abc')` are the dangerous cases: the first is 0
 * (an offer that expires on arrival) and the second is NaN (only fails at the wallet prompt).
 * @param {string} raw
 * @param {string} label
 * @param {{ min?: number, max?: number }} [range]
 * @returns {number | string}
 */
export const decimal = (raw, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
	if (typeof raw !== 'string' || !DECIMAL.test(raw)) return `${label} must be a number, e.g. 10`;
	const n = Number(raw);
	if (!Number.isFinite(n)) return `${label} must be a number, e.g. 10`;
	if (n < min) return `${label} must be at least ${min}`;
	if (n > max) return `${label} must be at most ${max}`;
	return n;
};

/**
 * Every number an offer is built from, checked together. The single source of this rule set: the page calls it while
 * the user types, the link builder calls it before emitting a URL, and buildElasticOffer refuses to build on it.
 * Pass credit and collateral (USDC, HBAR or WHBAR) to also check that they differ and that no amount has more
 * decimals than its token: such an amount would only fail when the offer is built, after the wallet steps ran.
 * @param {{ credit?: string, collateral?: string, collateralPerCredit: string, aprPercent: string, minCredit: string, limit: string, durationSec: number, validSec?: number }} t
 * @returns {string | null} the message to show, or null when the terms are acceptable
 */
export function termsProblem(t) {
	const credit = t.credit === undefined ? null : tokenName(t.credit);
	const collateral = t.collateral === undefined ? null : tokenName(t.collateral);
	if (t.credit !== undefined && !credit) return 'You can lend USDC or HBAR';
	if (t.collateral !== undefined && !collateral) return 'The collateral must be USDC or HBAR';
	if (credit && credit === collateral) return 'Credit and collateral must be different tokens';
	/** @type {[string, string, { min?: number, max?: number }][]} */
	const checks = [
		['Collateral per credit', t.collateralPerCredit, { min: Number.MIN_VALUE }],
		['APR %', t.aprPercent, { min: 0, max: MAX_APR_PERCENT }],
		['Smallest loan', t.minCredit, { min: 0 }],
		['Total limit', t.limit, { min: 0 }]
	];
	for (const [label, raw, range] of checks) {
		const v = decimal(raw, label, range);
		if (typeof v === 'string') return v;
	}
	if (fractionDigits(t.aprPercent) > APR_DECIMALS) return `APR % can have at most ${APR_DECIMALS} decimals`;
	if (credit) {
		const d = DECIMALS[credit];
		if (fractionDigits(t.minCredit) > d) return `Smallest loan can have at most ${d} decimals for ${credit}`;
		if (fractionDigits(t.limit) > d) return `Total limit can have at most ${d} decimals for ${credit}`;
	}
	if (collateral && fractionDigits(t.collateralPerCredit) > DECIMALS[collateral])
		return `Collateral per credit can have at most ${DECIMALS[collateral]} decimals for ${collateral}`;
	if (Number(t.minCredit) <= 0) return 'The smallest loan must be greater than 0';
	if (Number(t.limit) < Number(t.minCredit)) return 'The total limit cannot be less than the smallest loan';
	if (!Number.isFinite(t.durationSec) || t.durationSec < MIN_TERM_SEC)
		return `The term must be at least ${MIN_TERM_SEC / 60} minutes`;
	if (t.durationSec > MAX_TERM_SEC) return `The term can be at most ${Math.floor(MAX_TERM_SEC / 86_400)} days`;
	if (!Number.isFinite(t.validSec) || (t.validSec ?? 0) < MIN_VALID_SEC)
		return `The offer must stay valid for at least ${MIN_VALID_SEC / 60} minute`;
	return null;
}

/** USDC or HBAR, the only two tokens the app knows; HBAR is lent and locked as WHBAR. */
export const TOKENS = ['USDC', 'HBAR'];

/**
 * A token name as the app stores it, or null. Accepts WHBAR as a synonym for HBAR.
 * @param {unknown} v
 * @returns {'USDC' | 'HBAR' | null}
 */
export const tokenName = (v) => {
	const u = String(v).toUpperCase();
	if (u === 'HBAR' || u === 'WHBAR') return 'HBAR';
	return u === 'USDC' ? 'USDC' : null;
};
