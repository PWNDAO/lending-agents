import { describe, expect, it } from 'vitest';
import { parseUnits } from 'viem';
import { buildElasticOffer, termsOf } from './lend.js';
import { USDC, WHBAR } from './config.js';
import type { Hex } from './steps.js';

// These pin the arithmetic a lender's offer depends on. The EIP-712 envelope and the signature are pinned to the
// deployed contract in scripts/test/proposal-712.test.mjs, which needs a chain read; here the shapes are checked.
const proposer = '0x609714639991f70c5264a5f91f7fc5a39788ca93' as Hex;
const terms = {
	credit: 'USDC' as const,
	collateral: 'WHBAR' as const,
	collateralPerCredit: '25',
	minCredit: '1',
	limit: '20',
	aprPercent: '10',
	durationSec: 3 * 86_400,
	validSec: 86_400
};
const NOW = 1_800_000_000;

describe('elastic offer terms', () => {
	it('converts whole tokens to base units at each token`s own decimals', () => {
		// USDC 6 decimals, WHBAR 8 decimals: 25 WHBAR per USDC must become an integer in WHBAR's units.
		const perCredit = parseUnits('25', WHBAR.decimals);
		const cpcu = (10n ** BigInt(USDC.decimals) * 10n ** 38n) / perCredit;
		expect(cpcu).toBe(10n ** 6n * 10n ** 38n / 25n / 10n ** 8n);
		expect(parseUnits('1', USDC.decimals)).toBe(1_000_000n);
		expect(parseUnits('20', USDC.decimals)).toBe(20_000_000n);
	});

	it('states terms in the offer-format shape', () => {
		const t = termsOf({ expiration: NOW + 86_400 }, terms);
		expect(t.credit).toEqual({ symbol: 'USDC', min: '1', limit: '20' });
		expect(t.collateral).toEqual({ symbol: 'WHBAR', perCredit: '25' });
		expect(t.aprPercent).toBe('10');
		expect(t.durationSec).toBe(259_200);
		expect(t.expiresAt).toBe(NOW + 86_400);
	});

	it('rejects an offer with a zero collateral ratio instead of producing a broken one', async () => {
		await expect(buildElasticOffer(proposer, { ...terms, collateralPerCredit: '0' }, NOW)).rejects.toThrow(
			/greater than 0/
		);
	});

	it('rejects more decimals than the token has', async () => {
		await expect(buildElasticOffer(proposer, { ...terms, minCredit: '1.0000001' }, NOW)).rejects.toThrow(/6-decimal amount/);
	});
});
