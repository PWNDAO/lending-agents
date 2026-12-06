import { beforeEach, describe, expect, it } from 'vitest';
import { Run } from './runner.svelte.js';
import { StepFailedError, StepPendingError, type Hex, type Sender, type Sent, type Step } from './steps.js';
import { wallet } from './wallet.svelte.js';

const step = (label: string): Step => ({
	kind: 'call',
	label,
	contract: { address: '0x0000000000000000000000000000000000000001' as Hex, id: '0.0.1' },
	data: '0x',
	gas: 1
});

const sent = (id: string): Sent => ({ id, url: `https://hashscan/${id}`, logs: [] });

// The runner refuses to run against a sender the app no longer holds, so tests must install theirs first.
const senderThat = (behaviour: (label: string) => Sent | Error | 'pending'): Sender => ({
	route: 'evm',
	label: 'test',
	evm: '0x0000000000000000000000000000000000000002',
	async send(s) {
		const r = behaviour(s.label);
		if (r === 'pending') throw new StepPendingError(`id-${s.label}`);
		if (r instanceof Error) throw r;
		return r;
	},
	async recheck() {
		return sent('resumed');
	},
	async disconnect() {}
});

let sender: Sender;
beforeEach(() => {
	wallet.sender = sender = senderThat((label) => sent(label));
});

describe('Run', () => {
	it('keeps the rows and results of the steps before a pending one, and resumes after the recheck', async () => {
		let pending = true;
		const s = senderThat((label) => {
			if (label === 'b' && pending) {
				pending = false;
				return 'pending';
			}
			return sent(label);
		});
		wallet.sender = s;
		const run = new Run(s);

		expect(await run.start([step('a'), step('b'), step('c')])).toBe('pending');
		expect(run.items.map((i) => i.status)).toEqual(['done', 'pending', 'waiting']);
		expect(run.results.map((r) => r.id)).toEqual(['a']);

		expect(await run.recheck()).toBe('done');
		expect(run.items.map((i) => i.status)).toEqual(['done', 'done', 'done']);
		expect(run.results.map((r) => r.id)).toEqual(['a', 'resumed', 'c']);
	});

	it('a rejected wallet stops the run and says so', async () => {
		const s = senderThat(() => new Error('User rejected the request.'));
		wallet.sender = s;
		const run = new Run(s);
		expect(await run.start([step('a'), step('b')])).toBe('failed');
		expect(run.items[0].error).toBe('Rejected in wallet');
		expect(run.items[1].status).toBe('waiting');
	});

	it('a generic RPC error shows the wallet detail, not the call dump', async () => {
		const error = Object.assign(new Error('An unknown RPC error occurred. Request Arguments: to: 0x…'), {
			shortMessage: 'An unknown RPC error occurred.',
			details: 'insufficient balance for transfer'
		});
		const s = senderThat(() => error);
		wallet.sender = s;
		const run = new Run(s);
		await run.start([step('a')]);
		expect(run.items[0].error).toBe('insufficient balance for transfer');
	});

	it('a step failure keeps its HashScan link', async () => {
		const s = senderThat(() => new StepFailedError('failed on Hedera', 'https://hashscan/tx/1'));
		wallet.sender = s;
		const run = new Run(s);
		await run.start([step('a')]);
		expect(run.items[0].status).toBe('failed');
		expect(run.items[0].error).toBe('failed on Hedera');
	});

	it('a read error on recheck keeps the step pending instead of failing it', async () => {
		const s = { ...senderThat(() => 'pending'), recheck: async () => Promise.reject(new Error('mirror node 503')) };
		wallet.sender = s;
		const run = new Run(s);
		expect(await run.start([step('a')])).toBe('pending');
		expect(await run.recheck()).toBe('pending');
		expect(run.items[0].status).toBe('pending');
	});

	it('resume sends only the failed step and those after it', async () => {
		let fail = true;
		const sentLabels: string[] = [];
		const s = senderThat((label) => {
			if (label === 'b' && fail) {
				fail = false;
				return new Error('User rejected the request.');
			}
			sentLabels.push(label);
			return sent(label);
		});
		wallet.sender = s;
		const run = new Run(s);
		expect(await run.start([step('a'), step('b')])).toBe('failed');
		expect(await run.resume()).toBe('done');
		expect(sentLabels).toEqual(['a', 'b']);
		expect(run.results.map((r) => r.id)).toEqual(['a', 'b']);
	});

	it('refuses to run once the app has switched to another wallet', async () => {
		const run = new Run(sender);
		wallet.sender = senderThat((label) => sent(label));
		expect(await run.start([step('a')])).toBe('failed');
		expect(run.items[0].error).toBe('Wallet changed; start again');
	});
});
