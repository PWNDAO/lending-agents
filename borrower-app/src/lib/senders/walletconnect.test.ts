import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectWalletConnect } from './walletconnect.js';

function signer(topic: string, accountId: string, network = 'testnet') {
	return {
		topic,
		getLedgerId: () => ({ toString: () => network }),
		getAccountId: () => ({ toString: () => accountId }),
		getMetadata: () => ({ name: 'Test wallet' })
	};
}

const { connector, mirrorAccount, listeners } = vi.hoisted(() => {
	type Listener = (event: { topic: string }) => void;
	const listeners = new Map<string, Listener>();
	return {
		listeners,
		mirrorAccount: vi.fn(),
		connector: {
			init: vi.fn(),
			signers: [] as ReturnType<typeof signer>[],
			connectExtension: vi.fn(),
			openModal: vi.fn(),
			disconnect: vi.fn(),
			walletConnectClient: {
				on: (event: string, callback: Listener) => listeners.set(event, callback),
				off: (event: string, callback: Listener) => {
					if (listeners.get(event) === callback) listeners.delete(event);
				}
			}
		}
	};
});

vi.mock('@hashgraph/hedera-wallet-connect/dist/lib/dapp/index.js', () => ({
	DAppConnector: class {
		constructor() {
			return connector;
		}
	}
}));

vi.mock('../chain.js', () => ({ mirrorAccount }));

const address = '0x0000000000000000000000000000000000000001';

beforeEach(() => {
	vi.resetAllMocks();
	listeners.clear();
	connector.signers = [];
	mirrorAccount.mockResolvedValue({ evm: address });
	vi.stubGlobal('location', { origin: 'https://example.test' });
	const saved = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => saved.get(key) ?? null,
		setItem: (key: string, value: string) => saved.set(key, value),
		removeItem: (key: string) => saved.delete(key)
	});
});

afterEach(() => vi.unstubAllGlobals());

it('uses a testnet signer from the newly approved extension session', async () => {
	connector.signers = [signer('older', '0.0.10')];
	connector.connectExtension.mockImplementation(async () => {
		connector.signers.push(signer('new', '0.0.20', 'mainnet'), signer('new', '0.0.30'));
		return { topic: 'new' };
	});

	await connectWalletConnect({ extensionId: 'hashpack', onDisconnect: vi.fn() });

	expect(connector.connectExtension).toHaveBeenCalledWith('hashpack');
	expect(mirrorAccount).toHaveBeenCalledExactlyOnceWith('0.0.30');
	expect(JSON.parse(localStorage.getItem('borrow.wallet')!)).toEqual({
		route: 'walletconnect',
		topic: 'new',
		accountId: '0.0.30'
	});
});

it('restores the saved account and session even when other signers are available', async () => {
	connector.signers = [signer('saved', '0.0.10'), signer('old', '0.0.30'), signer('saved', '0.0.30')];

	await connectWalletConnect({ restore: { topic: 'saved', accountId: '0.0.30' }, onDisconnect: vi.fn() });

	expect(mirrorAccount).toHaveBeenCalledExactlyOnceWith('0.0.30');
	expect(connector.openModal).not.toHaveBeenCalled();
	expect(connector.connectExtension).not.toHaveBeenCalled();
});

it('restores a legacy connection when there is exactly one testnet signer', async () => {
	connector.signers = [signer('legacy', '0.0.10'), signer('other', '0.0.20', 'mainnet')];

	await connectWalletConnect({ restore: {}, onDisconnect: vi.fn() });

	expect(mirrorAccount).toHaveBeenCalledExactlyOnceWith('0.0.10');
});

it('requires a new selection for an ambiguous legacy connection', async () => {
	connector.signers = [signer('one', '0.0.10'), signer('two', '0.0.20')];

	await expect(connectWalletConnect({ restore: {}, onDisconnect: vi.fn() })).rejects.toThrow('choose an account');
	expect(mirrorAccount).not.toHaveBeenCalled();
});

it('ignores a deletion for another session and disconnects only the active one', async () => {
	connector.signers = [signer('old', '0.0.10'), signer('current', '0.0.20')];
	const onDisconnect = vi.fn();
	const current = await connectWalletConnect({ restore: { topic: 'current' }, onDisconnect });
	listeners.get('session_delete')?.({ topic: 'old' });
	expect(onDisconnect).not.toHaveBeenCalled();
	expect(localStorage.getItem('borrow.wallet')).toContain('current');

	await current.disconnect();

	expect(connector.disconnect).toHaveBeenCalledExactlyOnceWith('current');
	expect(localStorage.getItem('borrow.wallet')).toBeNull();
	expect(listeners.has('session_delete')).toBe(false);
});

it('clears the app connection when the active WalletConnect session expires', async () => {
	connector.signers = [signer('current', '0.0.20')];
	const onDisconnect = vi.fn();
	await connectWalletConnect({ restore: { topic: 'current' }, onDisconnect });
	listeners.get('session_expire')?.({ topic: 'current' });

	expect(onDisconnect).toHaveBeenCalledOnce();
	expect(localStorage.getItem('borrow.wallet')).toBeNull();
	expect(listeners.has('session_expire')).toBe(false);
	expect(connector.disconnect).not.toHaveBeenCalled();
});
