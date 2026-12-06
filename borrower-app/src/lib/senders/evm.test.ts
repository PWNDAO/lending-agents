import { afterEach, expect, it, vi } from 'vitest';
import { connectInjected, type InjectedWallet } from './evm.js';

const MAINNET = '0x127';
const TESTNET = '0x128';
const address = '0x0000000000000000000000000000000000000001';

function wallet({
	chain = MAINNET,
	switchError,
	needsAdding = false,
	wrappedSwitchError = false,
	changeOnApproval = false
}: {
	chain?: string;
	switchError?: number;
	needsAdding?: boolean;
	wrappedSwitchError?: boolean;
	changeOnApproval?: boolean;
} = {}) {
	const request = vi.fn(async ({ method }: { method: string }) => {
		switch (method) {
			case 'eth_chainId':
				return chain;
			case 'wallet_switchEthereumChain':
				if (needsAdding && wrappedSwitchError)
					throw Object.assign(new Error('Cannot switch network'), {
						code: -32603,
						data: { originalError: { code: 4902 } }
					});
				if (switchError || needsAdding)
					throw Object.assign(new Error('Cannot switch network'), { code: switchError ?? 4902 });
				chain = TESTNET;
				return null;
			case 'wallet_addEthereumChain':
				needsAdding = false;
				return null;
			case 'eth_requestAccounts':
				if (changeOnApproval) chain = MAINNET;
				return chain === TESTNET || changeOnApproval ? [address] : [];
			default:
				throw new Error(`Unexpected request ${method}`);
		}
	});
	return {
		input: {
			info: { name: 'Test wallet', rdns: 'example.test', icon: '', uuid: 'local' },
			provider: {
				request: request as InjectedWallet['provider']['request'],
				on: vi.fn(),
				removeListener: vi.fn()
			}
		},
		calls: () => request.mock.calls.map(([{ method }]) => method)
	};
}

afterEach(() => vi.unstubAllGlobals());

it('selects Hedera testnet before opening the account dialog', async () => {
	vi.stubGlobal('localStorage', {});
	const { input, calls } = wallet();
	expect((await connectInjected(input, false, () => {})).evm).toBe(address);
	expect(calls()).toEqual([
		'eth_chainId',
		'wallet_switchEthereumChain',
		'eth_chainId',
		'eth_requestAccounts',
		'eth_chainId'
	]);
});

it.each([false, true])('adds an unknown testnet before asking for the account (wrapped error: %s)', async (wrappedSwitchError) => {
	vi.stubGlobal('localStorage', {});
	const { input, calls } = wallet({ needsAdding: true, wrappedSwitchError });
	await connectInjected(input, false, () => {});
	expect(calls().filter((method) => method !== 'eth_chainId')).toEqual([
		'wallet_switchEthereumChain',
		'wallet_addEthereumChain',
		'wallet_switchEthereumChain',
		'eth_requestAccounts'
	]);
});

it('does not open the account dialog when the wallet requires a manual switch', async () => {
	const { input, calls } = wallet({ switchError: 4100 });
	await expect(connectInjected(input, false, () => {})).rejects.toThrow('Select Hedera testnet');
	expect(calls()).toEqual(['eth_chainId', 'wallet_switchEthereumChain']);
});

it('does not prompt or switch when restoring on mainnet', async () => {
	const { input, calls } = wallet();
	await expect(connectInjected(input, true, () => {})).rejects.toThrow('Select Hedera testnet');
	expect(calls()).toEqual(['eth_chainId']);
});

it('rejects an account response if the wallet changed networks during approval', async () => {
	const { input, calls } = wallet({ chain: TESTNET, changeOnApproval: true });
	await expect(connectInjected(input, false, () => {})).rejects.toThrow('Select Hedera testnet');
	expect(calls()).toEqual(['eth_chainId', 'eth_requestAccounts', 'eth_chainId']);
});
