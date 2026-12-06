import {
	TransactionReceiptNotFoundError,
	UserRejectedRequestError,
	createWalletClient,
	custom,
	type EIP1193Provider
} from 'viem';
import 'viem/window';
import { hederaTestnet } from 'viem/chains';
import { HASHSCAN } from '../config.js';
import { publicClient } from '../chain.js';
import { StepFailedError, StepPendingError, type Hex, type Sender, type Sent, type Step } from '../steps.js';
import { toEvmRequest } from './evm-tx.js';

export type InjectedWallet = {
	info: { uuid: string; name: string; icon: string; rdns: string };
	provider: EIP1193Provider;
};

const KEY = 'borrow.wallet';
let unlisten: (() => void) | null = null; // removes the listeners of the last connected wallet

// EIP-6963 discovery: every wallet extension announces itself, so there is no need for a provider registry.
export function discoverWallets(onChange: (w: InjectedWallet[]) => void): () => void {
	const found = new Map<string, InjectedWallet>();
	const onAnnounce = (e: Event) => {
		const d = (e as CustomEvent<InjectedWallet>).detail;
		if (!d?.info?.rdns || found.has(d.info.rdns)) return;
		found.set(d.info.rdns, d);
		onChange([...found.values()]);
	};
	window.addEventListener('eip6963:announceProvider', onAnnounce);
	window.dispatchEvent(new Event('eip6963:requestProvider'));
	const timer = setTimeout(() => {
		if (found.size === 0 && window.ethereum)
			onChange([
				{
					info: { uuid: 'injected', name: 'Browser wallet', icon: '', rdns: 'injected' },
					provider: window.ethereum
				}
			]);
	}, 500);
	return () => {
		clearTimeout(timer);
		window.removeEventListener('eip6963:announceProvider', onAnnounce);
	};
}

export async function connectInjected(
	w: InjectedWallet,
	silent: boolean,
	onChange: () => void
): Promise<Sender> {
	const accounts = (await w.provider.request({
		method: silent ? 'eth_accounts' : 'eth_requestAccounts'
	})) as Hex[];
	if (!accounts?.length) throw new Error('wallet not connected');
	const [address] = accounts;
	const client = createWalletClient({
		account: address,
		chain: hederaTestnet,
		transport: custom(w.provider)
	});

	if ((await client.getChainId()) !== 296) {
		if (silent) throw new Error('wallet is not on Hedera testnet');
		try {
			await client.switchChain({ id: 296 });
		} catch (e) {
			if (e instanceof UserRejectedRequestError) throw e;
			await client.addChain({ chain: hederaTestnet });
			await client.switchChain({ id: 296 });
		}
	}

	localStorage[KEY] = JSON.stringify({ route: 'evm', rdns: w.info.rdns });
	// One set of listeners at a time: `onChange` reconnects through here, and adding it again on every reconnect
	// would double the reconnects each account switch.
	unlisten?.();
	w.provider.on?.('accountsChanged', onChange);
	w.provider.on?.('chainChanged', onChange);
	const off = () => {
		w.provider.removeListener?.('accountsChanged', onChange);
		w.provider.removeListener?.('chainChanged', onChange);
		if (unlisten === off) unlisten = null;
	};
	unlisten = off;

	const sender: Sender = {
		route: 'evm',
		label: w.info.name,
		evm: address,
		async send(step, onSubmitted) {
			const hash = await client.sendTransaction({
				...toEvmRequest(step),
				account: address,
				chain: hederaTestnet
			});
			onSubmitted(hash);
			const url = `${HASHSCAN}/transaction/${hash}`;
			try {
				const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
				if (receipt.status !== 'success') throw new StepFailedError(`${step.label} failed on Hedera`, url);
				return { id: hash, url, logs: receipt.logs as Sent['logs'] };
			} catch (e) {
				// Submitted already: only a failed receipt is a failure. A timeout or an RPC error leaves the result
				// unknown, and a step reported failed could be resent (a second createLOAN opens a second loan).
				if (e instanceof StepFailedError) throw e;
				throw new StepPendingError(hash, url);
			}
		},
		// eth_signTypedData_v4 is the wallet's own ECDSA key, which is exactly what PWN's isValidSignatureNow expects
		// for an EOA proposer: no server-side key, and the lender keeps custody of the offer signature.
		async signTypedData(typed) {
			// viem types signTypedData from a literal type map; ours is built at runtime in proposal-712.mjs, so the
			// call is made through a loose shape. The values are pinned to the contract by proposal-712.test.mjs.
			const signTypedData = client.signTypedData as unknown as (a: Record<string, unknown>) => Promise<Hex>;
			return signTypedData({
				account: address,
				domain: typed.domain,
				types: typed.types,
				primaryType: typed.primaryType ?? 'Proposal',
				message: typed.message
			});
		},
		async recheck(hash) {
			const url = `${HASHSCAN}/transaction/${hash}`;
			try {
				const receipt = await publicClient.getTransactionReceipt({ hash: hash as Hex });
				if (receipt.status !== 'success') throw new StepFailedError('transaction failed on Hedera', url);
				return { id: hash, url, logs: receipt.logs as Sent['logs'] };
			} catch (e) {
				if (e instanceof TransactionReceiptNotFoundError) return 'pending';
				throw e;
			}
		},
		async disconnect() {
			off();
			localStorage.removeItem(KEY);
		}
	};
	return sender;
}

export const savedWallet = (): { route: 'evm' | 'walletconnect'; rdns?: string } | null => {
	try {
		return JSON.parse(localStorage[KEY] ?? 'null');
	} catch {
		return null;
	}
};

// Discovery is event-driven, so waiting for one specific wallet means waiting for its announcement (or the
// 500 ms fallback). Resolves with everything found when that wallet appears or the deadline passes.
export function discoverWallet(rdns: string, timeoutMs = 800): Promise<InjectedWallet[]> {
	return new Promise((resolve) => {
		const found = new Map<string, InjectedWallet>();
		let off: (() => void) | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let settled = false;
		// A wallet may announce itself synchronously while `discoverWallets` is still wiring up, so cleanup
		// touches only variables that already exist and leaves `off`/`timer` to be undone below.
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			off?.();
			resolve([...found.values()]);
		};
		off = discoverWallets((list) => {
			for (const w of list) found.set(w.info.rdns, w);
			if (found.has(rdns)) finish();
		});
		if (settled) off();
		else timer = setTimeout(finish, timeoutMs);
	});
}
