import { describe, expect, it } from 'vitest';
import { AccountId, Timestamp, TransactionId } from '@hiero-ledger/sdk';
import { toMirrorTxId } from './chain.js';

// The mirror node rejects anything but `shard.realm.num-sss-nnn`. Replacing every dot (the first version did)
// produced `0-0-1001-...`, which it answered with "Invalid Transaction id".
describe('toMirrorTxId', () => {
	it('keeps the account id intact and separates seconds and nanos', () => {
		const id = new TransactionId(AccountId.fromString('0.0.1001'), new Timestamp(1796499130, 123456789));
		expect(id.toString()).toBe('0.0.1001@1796499130.123456789'); // what walletconnect.ts passes in
		expect(toMirrorTxId(id.toString())).toBe('0.0.1001-1796499130-123456789');
	});

	it('leaves a consensus timestamp alone', () => {
		expect(toMirrorTxId('1796499130.123456789')).toBe('1796499130.123456789');
	});

	it('leaves an already-mirror id alone', () => {
		expect(toMirrorTxId('0.0.1001-1796499130-123456789')).toBe('0.0.1001-1796499130-123456789');
	});
});
