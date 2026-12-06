// The link an agent hands a human to publish a loan offer: /ui/#/lend?apr=10&perCredit=25…
//
// The human should never have to type terms into the form. An agent that has decided the terms calls this and gives
// the URL; the page prefills it and the human only connects a wallet and approves. Pure, so it runs in Node for the
// skill and can be tested without a browser.
//
// Query keys are the page's: credit, collateral, perCredit, min, limit, apr, days, validHours.
// Token values are USDC or HBAR (the page maps HBAR to WHBAR).

import { termsProblem, tokenName } from "./lend-terms.mjs";

// The rules live in lend-terms.mjs, shared with the page, so a link can never be generated for terms the page or the
// chain would reject. Re-exported for callers that imported them from here.
export { MIN_TERM_SEC, MAX_APR_PERCENT } from "./lend-terms.mjs";

/**
 * @param {{ credit?: string, collateral?: string, perCredit: string, min: string, limit: string, apr: string, days: string|number, validHours?: string|number }} t
 * @param {{ appUrl?: string }} [opts] absolute app URL, e.g. https://gateway.example/ui
 * @returns {{ url: string } | { error: string }}
 */
export function lendLink(t, { appUrl } = {}) {
	const credit = tokenName(t.credit ?? 'USDC');
	const collateral = tokenName(t.collateral ?? 'HBAR');
	if (!credit) return { error: `credit must be USDC or HBAR, got ${JSON.stringify(t.credit)}` };
	if (!collateral) return { error: `collateral must be USDC or HBAR, got ${JSON.stringify(t.collateral)}` };
	if (credit === collateral) return { error: 'credit and collateral must be different tokens' };

	const days = Number(t.days ?? 3);
	const validHours = Number(t.validHours ?? 24);
	// Same validator the page runs, so the link and the form agree by construction rather than by convention.
	const problem = termsProblem({
		collateralPerCredit: t.perCredit,
		aprPercent: t.apr,
		minCredit: t.min,
		limit: t.limit,
		durationSec: days * 86_400,
		validSec: validHours * 3600
	});
	if (problem) return { error: problem };

	const qs = new URLSearchParams({
		credit,
		collateral,
		perCredit: t.perCredit,
		min: t.min,
		limit: t.limit,
		apr: t.apr,
		days: String(days),
		validHours: String(validHours)
	});
	// The page is hash-routed, so the query belongs inside the hash.
	const base = (appUrl ?? '').replace(/\/+$/, '');
	if (!base) return { error: 'appUrl is required: the link must be absolute for a human to open it' };
	if (!/^https?:\/\/[^/]+/.test(base)) return { error: 'appUrl must be an absolute http(s) URL' };
	return { url: `${base}/#/lend?${qs}` };
}
