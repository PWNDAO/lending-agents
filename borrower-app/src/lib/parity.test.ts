import { describe, expect, it } from 'vitest';
import { buildElasticOffer as uiBuild, termsProblem } from './lend.js';
// The code an agent runs (scripts/), compared with the code the page runs.
import { lendLink } from '../../../scripts/lib/lend-link.mjs';

// The page (this tree) and the agent scripts (scripts/) build and validate offers separately. These tests live here,
// not in scripts/test, because importing lend.ts needs Vite's resolution (./config.js -> .ts, JSON imports); plain
// `node --test` cannot load it.

describe('link builder and lend page', () => {
	// They share one validator (scripts/lib/lend-terms.mjs); this catches a future rule added to only one side.
	it('accept and reject the same terms', () => {
		type Row = { perCredit: string; min: string; limit: string; apr: string; days: string; validHours?: string; credit?: string; collateral?: string };
		const matrix: Row[] = [
			{ perCredit: '10', min: '1', limit: '1', apr: '15', days: '3', validHours: '24' }, // valid
			{ perCredit: '16', min: '0.5', limit: '16', apr: '10', days: '30', validHours: '1' }, // valid, other shape
			{ perCredit: '10', min: '1', limit: '1', apr: '160001', days: '3' }, // apr over max
			{ perCredit: '10', min: '0', limit: '1', apr: '10', days: '3' }, // min zero
			{ perCredit: '10', min: '5', limit: '1', apr: '10', days: '3' }, // limit below min
			{ perCredit: '0', min: '1', limit: '1', apr: '10', days: '3' }, // perCredit zero
			{ perCredit: '10', min: '1', limit: '1', apr: '10', days: '0' }, // term too short
			{ perCredit: '10', min: '1', limit: '1', apr: '10', days: '3', validHours: '0' }, // validity too short
			{ perCredit: 'x', min: '1', limit: '1', apr: '10', days: '3' }, // not a number
			{ perCredit: '10', min: '1', limit: '1', apr: '10', days: '3', credit: 'USDC', collateral: 'USDC' }, // same token
			{ perCredit: '10', min: '0.0000001', limit: '1', apr: '10', days: '3', credit: 'USDC' }, // finer than USDC
			{ perCredit: '0.0650001', min: '1', limit: '2', apr: '4', days: '7', credit: 'HBAR', collateral: 'USDC' }, // rate finer than USDC
			{ perCredit: '10', min: '1', limit: '1', apr: '4.005', days: '3' }, // APR finer than the contract stores
			{ perCredit: '10', min: '1', limit: '1', apr: '10', days: '12000' } // term past 1e9 s, read as a date
		];
		for (const t of matrix) {
			const credit = t.credit ?? 'HBAR';
			const collateral = t.collateral ?? 'USDC';
			// The page's selects hold WHBAR for HBAR; the link uses HBAR. Both name the same token.
			const page = termsProblem({
				credit: credit === 'HBAR' ? 'WHBAR' : credit,
				collateral: collateral === 'HBAR' ? 'WHBAR' : collateral,
				collateralPerCredit: t.perCredit,
				aprPercent: t.apr,
				minCredit: t.min,
				limit: t.limit,
				durationSec: Number(t.days) * 86_400,
				validSec: Number(t.validHours ?? 24) * 3600
			});
			const link = lendLink({ ...t, credit, collateral }, { appUrl: 'https://gateway.example/ui' });
			// Both reject, or both accept. The messages may differ, the decision must not.
			expect('error' in link, `disagree on ${JSON.stringify(t)}: page=${page ?? 'ok'} link=${'error' in link ? link.error : 'ok'}`).toBe(
				page !== null
			);
		}
	});
});

describe('browser and CLI offer builders', () => {
	// Same integer fields by different routes (viem toHex vs ethers toBeHex, Number vs parseUnits): if they diverged, a
	// UI-published offer would hash differently from a CLI one. All but the random nonce and the timestamps must match.
	// The CLI build reads the latest block from the testnet RPC.
	it('agree on every deterministic field', async () => {
		// Loaded at runtime so svelte-check does not type-check the scripts' plain JS (and its ethers) as app code.
		const scripts = new URL('../../../scripts/', import.meta.url).href;
		const { buildElasticOffer: cliBuild } = await import(/* @vite-ignore */ `${scripts}lib/pwn.mjs`);
		const { ethers } = await import(/* @vite-ignore */ `${scripts}node_modules/ethers/lib.esm/index.js`);
		const wallet = ethers.Wallet.createRandom();
		const now = 1_800_000_000;
		const t = {
			credit: 'USDC',
			collateral: 'WHBAR',
			collateralPerCredit: '25',
			minCredit: '1',
			limit: '20',
			aprPercent: '10',
			durationSec: 259_200,
			validSec: 86_400
		} as const;

		const cli = await cliBuild(wallet, t);
		const ui = await uiBuild(wallet.address as `0x${string}`, t, now);

		const drop = new Set(['nonce', 'utilizedCreditId', 'expiration']);
		const pick = (o: Record<string, unknown>) =>
			Object.fromEntries(Object.entries(o).filter(([k]) => !drop.has(k)).map(([k, v]) => [k, String(v).toLowerCase()]));
		expect(pick(ui as never)).toEqual(pick(cli));
		// The UI build was pinned to `now`, so its expiration is exactly now + validity.
		expect(BigInt((ui as { expiration: bigint | string }).expiration) - BigInt(now)).toBe(BigInt(t.validSec));
	}, 60_000);
});
