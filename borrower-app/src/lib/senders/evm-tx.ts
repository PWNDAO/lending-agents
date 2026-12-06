import { encodeFunctionData } from 'viem';
import { GAS, tokenAbi } from '../config.js';
import type { Hex, Step } from '../steps.js';

// A Step as an EIP-1193 transaction: value in weibars (1 tinybar = 10^10 weibars), which is what the relay expects.
export function toEvmRequest(step: Step): { to: Hex; data: Hex; value?: bigint; gas: bigint } {
	switch (step.kind) {
		case 'associate':
			// HIP-719 token facade: associate() on the token's EVM address.
			return {
				to: step.token.address,
				data: encodeFunctionData({ abi: tokenAbi, functionName: 'associate' }),
				gas: BigInt(GAS.associate)
			};
		case 'approve':
			return {
				to: step.token.address,
				data: encodeFunctionData({
					abi: tokenAbi,
					functionName: 'approve',
					args: [step.spender.address, step.amount]
				}),
				gas: BigInt(step.gas)
			};
		case 'call':
			return {
				to: step.contract.address,
				data: step.data,
				value: step.value ? step.value * 10n ** 10n : undefined,
				gas: BigInt(step.gas)
			};
	}
}
