export type Hex = `0x${string}`;
export type Ref = { address: Hex; id: string }; // EVM address + Hedera 0.0.x ID of a contract or token
export type Step =
	| { kind: 'associate'; label: string; token: Ref }
	| {
			kind: 'approve';
			label: string;
			token: Ref;
			hts: boolean;
			spender: Ref;
			amount: bigint;
			gas: number;
	  }
	| { kind: 'call'; label: string; contract: Ref; data: Hex; value?: bigint; gas: number }; // value in tinybars
export type Sent = { id: string; url: string; logs: { address: string; topics: Hex[]; data: Hex }[] };
export type Account = { id: string; evm: Hex; tinybars: bigint }; // evm = the address PWN sees as msg.sender

export interface Sender {
	route: 'evm' | 'walletconnect';
	label: string; // wallet name for the header
	evm: Hex; // identity: the borrower address on loans and reserved offers
	send(step: Step, onSubmitted: (id: string) => void): Promise<Sent>; // resolves on SUCCESS
	// EIP-712 over the wallet's ECDSA key, for a PWN proposal (scripts/lib/proposal-712.mjs). Only a proposer needs
	// this; a borrower never signs a proposal, so a sender that cannot do it says so rather than faking it.
	signTypedData?(typed: { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType?: string; message: Record<string, unknown> }): Promise<Hex>;
	recheck(id: string): Promise<Sent | 'pending'>;
	disconnect(): Promise<void>;
}

export class StepPendingError extends Error {
	constructor(
		readonly id: string,
		readonly url?: string
	) {
		super('submitted; result not seen yet');
	}
}

export class StepFailedError extends Error {
	constructor(
		message: string,
		readonly url?: string
	) {
		super(message);
	}
}
