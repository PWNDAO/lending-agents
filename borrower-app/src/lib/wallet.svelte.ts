import { mirrorAccount } from './chain.js';
import {
	connectInjected,
	discoverWallet,
	savedWallet,
	type InjectedWallet
} from './senders/evm.js';
import type { Account, Sender } from './steps.js';

class Wallet {
	// $state.raw: a Sender holds viem clients and SDK objects, which must not be deep-proxied.
	sender = $state.raw<Sender | null>(null);
	account = $state.raw<Account | null>(null); // null while connected = no Hedera account for this address yet
	status = $state<'idle' | 'connecting' | 'connected'>('idle');
	error = $state<string | null>(null);
}

export const wallet = new Wallet();

const reset = () => {
	wallet.sender = null;
	wallet.account = null;
	wallet.status = 'idle';
};

export async function connectEvm(w: InjectedWallet): Promise<void> {
	await connect(async () => {
		const sender = await connectInjected(w, false, restore);
		wallet.sender = sender;
		wallet.account = await mirrorAccount(sender.evm);
	});
}

export async function connectHedera(extensionId?: string): Promise<void> {
	await connect(async () => {
		// Loaded on demand: the WalletConnect chunk is ~400 kB and most visitors use a browser wallet.
		const { connectWalletConnect } = await import('./senders/walletconnect.js');
		const sender = await connectWalletConnect({ extensionId, silent: false, onDisconnect: disconnect });
		wallet.sender = sender;
		wallet.account = await mirrorAccount(sender.evm);
	});
}

async function connect(run: () => Promise<void>): Promise<void> {
	wallet.status = 'connecting';
	wallet.error = null;
	try {
		await run();
		wallet.status = 'connected';
	} catch (e) {
		wallet.error = (e as Error).message;
		wallet.status = 'idle';
	}
}

export async function disconnect(): Promise<void> {
	await wallet.sender?.disconnect().catch(() => {});
	reset();
}

// Silent reconnect on load; a failed restore means the wallet is gone, locked or moved off testnet.
export async function restore(): Promise<void> {
	const saved = savedWallet();
	if (!saved) return;
	wallet.status = 'connecting';
	try {
		if (saved.route === 'evm') {
			const rdns = saved.rdns;
			if (!rdns) throw new Error('no wallet id saved');
			const wallets = await discoverWallet(rdns);
			const w = wallets.find((x) => x.info.rdns === saved.rdns);
			if (!w) throw new Error('wallet not found');
			const sender = await connectInjected(w, true, restore);
			wallet.sender = sender;
			wallet.account = await mirrorAccount(sender.evm);
		} else {
			const { connectWalletConnect } = await import('./senders/walletconnect.js');
			const sender = await connectWalletConnect({ silent: true, onDisconnect: disconnect });
			wallet.sender = sender;
			wallet.account = await mirrorAccount(sender.evm);
		}
		wallet.status = 'connected';
	} catch {
		localStorage.removeItem('borrow.wallet');
		reset();
	}
}

export async function refreshAccount(): Promise<void> {
	if (!wallet.sender) return;
	wallet.account = await mirrorAccount(wallet.sender.evm);
}

// The connect dialog lives in the layout; any page can ask for it without threading a prop through.
let opener: (() => void) | null = null;
export const setConnectOpener = (fn: (() => void) | null) => (opener = fn);
export const openConnect = () => opener?.();
