// Print the /ui/#/lend link a human opens to publish an offer with terms you chose.
//
//   node lend-link.mjs --credit HBAR --collateral USDC --per-credit 10 --min 1 --limit 1 --apr 15 --days 3
//   node lend-link.mjs ... --app <gateway>/ui        # the app origin; defaults to deployments/site.json + /ui
//   node lend-link.mjs ... --account 0.0.N           # also refuse a --limit that account cannot back (see balances.mjs)
//
// Prints only the URL on success, so it can be captured; prints the reason and exits 1 when the terms are invalid.
// Nothing is signed or sent: this decides and validates the terms, the human approves them in their wallet.
import { lendLink } from "./lib/lend-link.mjs";
import { tokenName } from "./lib/lend-terms.mjs";
import { GATEWAY } from "./lib/site.mjs";
import { backingProblem, readBalances } from "./lib/wallet-balances.mjs";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 ? args[i + 1] : fallback;
};

const terms = {
	credit: arg("credit", "USDC"),
	collateral: arg("collateral", "HBAR"),
	perCredit: arg("per-credit", "25"),
	min: arg("min", "1"),
	limit: arg("limit", "20"),
	apr: arg("apr", "10"),
	days: arg("days", "3"),
	validHours: arg("valid-hours", "24")
};
const out = lendLink(terms, { appUrl: arg("app", `${GATEWAY}/ui`) });
if ("error" in out) {
	console.error(out.error);
	process.exit(1);
}

// With --account, refuse a limit the lender's wallet cannot back: the page would open with its button disabled.
const account = arg("account");
if (account) {
	const problem = backingProblem(await readBalances(account), tokenName(terms.credit), terms.limit);
	if (problem) {
		console.error(problem);
		process.exit(1);
	}
}
console.log(out.url);
