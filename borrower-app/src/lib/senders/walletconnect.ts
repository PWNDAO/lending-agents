import {
	DAppConnector,
	type DAppSigner
} from '@hashgraph/hedera-wallet-connect/dist/lib/dapp/index.js';
import {
	HederaChainId,
	HederaJsonRpcMethod,
	HederaSessionEvent
} from '@hashgraph/hedera-wallet-connect/dist/lib/shared/index.js';
import { LedgerId } from '@hiero-ledger/sdk';
import { HASHSCAN, REOWN_PROJECT_ID } from '../config.js';
import { contractLogs, mirrorAccount, mirrorResult, waitMirrorResult } from '../chain.js';
import { StepFailedError, StepPendingError, type Account, type Hex, type Sender } from '../steps.js';
import { toNativeTx } from './native-tx.js';

// Native Hedera over WalletConnect: works with any account type, including ED25519 and mobile wallets.
// Only the dist/lib entry points are imported: dist/reown pulls in ethers and AppKit, which this app does not use.
const KEY = 'borrow.wallet';
let connector: DAppConnector | null = null;
let stopWatchingSession: (() => void) | null = null;

export async function initConnector(): Promise<DAppConnector> {
	if (connector) return connector;
	const c = new DAppConnector(
		{
			name: 'PWN borrow',
			description: 'Borrow against HBAR or USDC from PWN offers on Hedera testnet',
			url: location.origin,
			icons: []
		},
		LedgerId.TESTNET,
		REOWN_PROJECT_ID,
		Object.values(HederaJsonRpcMethod),
		[HederaSessionEvent.ChainChanged, HederaSessionEvent.AccountsChanged],
		[HederaChainId.Testnet],
		'error'
	);
	await c.init({ logger: 'error' });
	connector = c;
	return c;
}

export const availableExtensions = (c: DAppConnector) => c.extensions.filter((e) => e.available);

export async function connectWalletConnect({
	extensionId,
	restore,
	onDisconnect
}: {
	extensionId?: string;
	restore?: { topic?: string; accountId?: string };
	onDisconnect: () => void;
}): Promise<Sender> {
	const c = await initConnector();
	const session = restore
		? null
		: await (extensionId ? c.connectExtension(extensionId) : c.openModal(undefined, true));

	const topic = session?.topic ?? restore?.topic;
	const matching = c.signers.filter((signer) =>
		signer.getLedgerId().toString() === LedgerId.TESTNET.toString() &&
		(!topic || signer.topic === topic) &&
		(!restore?.accountId || signer.getAccountId().toString() === restore.accountId)
	);
	// Older saved connections have no session or account. Restore them only if the choice is unambiguous.
	if ((restore && matching.length !== 1) || (!restore && !topic))
		throw new Error('Reconnect your Hedera testnet wallet to choose an account.');
	const signer: DAppSigner | undefined = matching[0];
	if (!signer) throw new Error('The approved WalletConnect session has no Hedera testnet account.');

	const accountId = signer.getAccountId().toString();
	const account: Account | null = await mirrorAccount(accountId);
	if (!account) throw new Error(`account ${accountId} not found on Hedera testnet`);

	const saved = JSON.stringify({ route: 'walletconnect', topic: signer.topic, accountId });
	const clearSavedSession = () => {
		if (localStorage.getItem(KEY) === saved) localStorage.removeItem(KEY);
	};
	const sessionEnded = ({ topic: endedTopic }: { topic: string }) => {
		if (endedTopic !== signer.topic) return;
		unwatch();
		clearSavedSession();
		onDisconnect();
	};
	const unwatch = () => {
		c.walletConnectClient?.off('session_delete', sessionEnded);
		c.walletConnectClient?.off('session_expire', sessionEnded);
		if (stopWatchingSession === unwatch) stopWatchingSession = null;
	};
	stopWatchingSession?.();
	localStorage.setItem(KEY, saved);
	c.walletConnectClient?.on('session_delete', sessionEnded);
	c.walletConnectClient?.on('session_expire', sessionEnded);
	stopWatchingSession = unwatch;

	return {
		route: 'walletconnect',
		label: signer.getMetadata().name,
		evm: account.evm as Hex,
		async send(step, onSubmitted) {
			// No freezeWithSigner here: it calls freeze() without a client, which needs node account ids and throws
			// "`nodeAccountId` must be set or `client` must be provided with `freezeWith`". The DAppSigner freezes
			// with its own client inside signTransaction, which executeWithSigner reaches through signer.call(tx).
			const tx = toNativeTx(step, accountId);
			const resp = await tx.executeWithSigner(signer);
			const id = resp.transactionId.toString();
			onSubmitted(id);
			// Submitted already: a mirror-node error leaves the result unknown, so it is pending, never failed (a step
			// reported failed could be resent, and a second createLOAN opens a second loan).
			try {
				const r = await waitMirrorResult(id);
				if (r === 'pending') throw new StepPendingError(id);
				if (r.result !== 'SUCCESS')
					throw new StepFailedError(`${step.label}: ${r.result}`, `${HASHSCAN}/transaction/${r.timestamp}`);
				return {
					id,
					url: `${HASHSCAN}/transaction/${r.timestamp}`,
					logs: await contractLogs(id)
				};
			} catch (e) {
				if (e instanceof StepFailedError || e instanceof StepPendingError) throw e;
				throw new StepPendingError(id);
			}
		},
		// signTypedData is deliberately absent. A WalletConnect signer holds a Hedera key, which may be ED25519 and has
		// no ECDSA form to sign EIP-712 with, so the Sender contract's "a sender that cannot do it says so" is met by
		// omitting the method: the lend page checks for it and explains the CLI fallback before the form is filled.
		// Defining a throwing method here instead would make every signer look capable, and the failure would land
		// only after the whole form was complete.
		async recheck(id) {
			const r = await mirrorResult(id);
			if (!r) return 'pending';
			if (r.result !== 'SUCCESS')
				throw new StepFailedError(`transaction: ${r.result}`, `${HASHSCAN}/transaction/${r.timestamp}`);
			return {
				id,
				url: `${HASHSCAN}/transaction/${r.timestamp}`,
				logs: await contractLogs(id)
			};
		},
		async disconnect() {
			unwatch();
			clearSavedSession();
			await c.disconnect(signer.topic);
		}
	};
}
