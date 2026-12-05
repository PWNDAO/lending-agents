import {
	AccountAllowanceApproveTransaction,
	AccountId,
	ContractExecuteTransaction,
	ContractId,
	Hbar,
	TokenAssociateTransaction,
	TokenId,
	type Transaction
} from '@hiero-ledger/sdk';
import { encodeFunctionData } from 'viem';
import { tokenAbi } from '../config.js';
import type { Step } from '../steps.js';

const hexToBytes = (hex: string): Uint8Array =>
	new Uint8Array((hex.replace(/^0x/, '').match(/.{2}/g) ?? []).map((b) => parseInt(b, 16)));

// A Step as a native Hedera transaction. The wallet signs it; nothing here touches a key.
export function toNativeTx(step: Step, accountId: string): Transaction {
	const owner = AccountId.fromString(accountId);
	switch (step.kind) {
		case 'associate':
			return new TokenAssociateTransaction()
				.setAccountId(owner)
				.setTokenIds([TokenId.fromString(step.token.id)]);
		case 'approve':
			if (step.hts) {
				if (step.amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('amount too large');
				return new AccountAllowanceApproveTransaction().approveTokenAllowance(
					TokenId.fromString(step.token.id),
					owner,
					AccountId.fromString(step.spender.id),
					Number(step.amount)
				);
			}
			return new ContractExecuteTransaction()
				.setContractId(ContractId.fromString(step.token.id))
				.setGas(step.gas)
				.setFunctionParameters(
					hexToBytes(
						encodeFunctionData({
							abi: tokenAbi,
							functionName: 'approve',
							args: [step.spender.address, step.amount]
						})
					)
				)
				.setMaxTransactionFee(new Hbar(10));
		case 'call': {
			const tx = new ContractExecuteTransaction()
				.setContractId(ContractId.fromString(step.contract.id))
				.setGas(step.gas)
				.setFunctionParameters(hexToBytes(step.data))
				// A cap, not the cost: createLOAN was charged ~0.83 HBAR on testnet.
				.setMaxTransactionFee(new Hbar(10));
			if (step.value) tx.setPayableAmount(Hbar.fromTinybars(step.value.toString()));
			return tx;
		}
	}
}
