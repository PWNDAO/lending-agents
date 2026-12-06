// The link an agent hands a human to publish a loan offer: /ui/#/lend?apr=10&perCredit=25…
//
// The human should never have to type terms into the form. An agent that has decided the terms calls this and gives
// the URL; the page prefills it and the human only connects a wallet and approves. Pure, so it runs in Node for the
// skill and can be tested without a browser.
//
// Query keys are the page's: credit, collateral, perCredit, min, limit, apr, days, validHours.
// Token values are USDC or HBAR (the page maps HBAR to WHBAR).

// Mirrors the contract's own limits, so a link is never generated for terms the chain would reject.
export const MIN_TERM_SEC = 600;
export const MAX_APR_PERCENT = 160_000;

const DECIMAL = /^\d+(\.\d+)?$/;

/**
 * @param {{ credit?: string, collateral?: string, perCredit: string, min: string, limit: string, apr: string, days: string|number, validHours?: string|number }} t
 * @param {{ appUrl?: string }} [opts] absolute app URL, e.g. https://gateway.example/ui
 * @returns {{ url: string } | { error: string }}
 */
export function lendLink(t, { appUrl } = {}) {
	const credit = token(t.credit ?? 'USDC');
	const collateral = token(t.collateral ?? 'HBAR');
	if ('error' in credit) return credit;
	if ('error' in collateral) return collateral;
	if (credit.token === collateral.token) return { error: 'credit and collateral must be different tokens' };

	for (const [key, label, v] of [
		['perCredit', 'perCredit', t.perCredit],
		['min', 'min', t.min],
		['limit', 'limit', t.limit],
		['apr', 'apr', t.apr]
	]) {
		if (typeof v !== 'string' || !DECIMAL.test(v)) return { error: `${label} must be a plain decimal number, got ${JSON.stringify(v)}` };
		void key;
	}
	if (Number(t.perCredit) <= 0) return { error: 'perCredit must be greater than 0' };
	if (Number(t.apr) > MAX_APR_PERCENT) return { error: `apr must be at most ${MAX_APR_PERCENT}` };
	if (Number(t.min) <= 0) return { error: 'min must be greater than 0' };
	if (Number(t.limit) < Number(t.min)) return { error: 'limit cannot be less than min' };

	const days = Number(t.days ?? 3);
	if (!Number.isFinite(days) || days * 86_400 < MIN_TERM_SEC) return { error: `days must be at least ${MIN_TERM_SEC / 86_400} (the contract minimum term)` };
	const validHours = Number(t.validHours ?? 24);
	if (!Number.isFinite(validHours) || validHours < 1 / 60) return { error: 'validHours must be at least 0.017 (1 minute)' };

	const qs = new URLSearchParams({
		credit: credit.token,
		collateral: collateral.token,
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

function token(v) {
	const u = String(v).toUpperCase();
	if (u === 'HBAR' || u === 'WHBAR') return { token: 'HBAR' };
	if (u === 'USDC') return { token: 'USDC' };
	return { error: `token must be USDC or HBAR, got ${JSON.stringify(v)}` };
}
