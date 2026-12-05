import { describe, expect, it } from 'vitest';
import { Client, Transaction, TransactionId, type Signer } from '@hiero-ledger/sdk';
import { toNativeTx } from './native-tx.js';
import type { Step } from '../steps.js';

// A signer mirroring DAppSigner.signTransaction: freeze with its own client when the transaction is not frozen.
// Freezing needs only the client's node list, so this makes no network calls.
function fakeSigner(client: Client): Signer {
	const populate = (tx: Transaction) => tx.setTransactionId(TransactionId.generate('0.0.1001'));
	const sign = (tx: Transaction) => {
		if (!tx.isFrozen()) tx.freezeWith(client);
		return tx;
	};
	return {
		populateTransaction: async (tx: Transaction) => void populate(tx),
		signTransaction: async (tx: Transaction) => sign(tx),
		call: async (tx: Transaction) => {
			populate(tx);
			sign(tx);
			return { transactionId: tx.transactionId };
		}
	} as unknown as Signer;
}

const associate: Step = {
	kind: 'associate',
	label: 'associate USDC',
	token: { address: '0x0000000000000000000000000000000000068cda', id: '0.0.429274' }
};

describe('walletconnect send path', () => {
	it('signs an unfrozen transaction: the signer freezes it, so no nodeAccountId error', async () => {
		const client = Client.forTestnet();
		const tx = toNativeTx(associate, '0.0.1001');
		expect(tx.isFrozen()).toBe(false);
		const resp = await tx.executeWithSigner(fakeSigner(client));
		expect(resp.transactionId?.toString()).toContain('0.0.1001');
		client.close();
	});

	it('freezeWithSigner with a client works; the bug was calling it without one', async () => {
		const client = Client.forTestnet();
		const tx = toNativeTx(associate, '0.0.1001');
		tx.setTransactionId(TransactionId.generate('0.0.1001'));
		await tx.freezeWith(client);
		expect(tx.isFrozen()).toBe(true);
		expect(tx.nodeAccountIds?.length).toBeGreaterThan(0);
		client.close();
	});

	it('freezing with no client and no node ids is what produced the reported error', () => {
		const tx = toNativeTx(associate, '0.0.1001');
		expect(() => tx.freeze()).toThrow(/nodeAccountId/i);
	});
});
