import { UserRejectedRequestError } from 'viem';
import { wallet } from './wallet.svelte.js';
import { StepFailedError, StepPendingError, type Sender, type Sent, type Step } from './steps.js';

export type ItemStatus = 'waiting' | 'confirm' | 'submitted' | 'done' | 'failed' | 'pending';
export type Item = {
	step: Step;
	status: ItemStatus;
	id?: string;
	url?: string;
	error?: string;
};

export class Run {
	items = $state<Item[]>([]);
	results: Sent[] = [];

	constructor(private sender: Sender) {}

	async start(steps: Step[]): Promise<'done' | 'failed' | 'pending'> {
		this.items = steps.map((step) => ({ step, status: 'waiting' }));
		this.results = [];
		return this.runFrom(0);
	}

	// Re-checks the pending step only; when the network reports success, the rest of the plan continues.
	async recheck(): Promise<'done' | 'failed' | 'pending'> {
		const i = this.items.findIndex((x) => x.status === 'pending');
		if (i < 0) return 'done';
		const item = this.items[i];
		try {
			const sent = await this.sender.recheck(item.id!);
			if (sent === 'pending') return 'pending';
			item.status = 'done';
			item.error = undefined;
			item.url = sent.url;
			this.results.push(sent);
		} catch (e) {
			// Only a result the network reported is a failure; a read error leaves the step pending, to check again.
			if (!(e instanceof StepFailedError)) {
				item.error = shortMessage(e);
				return 'pending';
			}
			item.status = 'failed';
			item.error = e.message;
			if (e.url) item.url = e.url;
			return 'failed';
		}
		return this.runFrom(i + 1);
	}

	// Sends again from the failed step on, keeping the steps already done. Starting the plan over instead would resend
	// a createLOAN or repayLOAN that already went through when only a later step (an unwrap) failed.
	async resume(): Promise<'done' | 'failed' | 'pending'> {
		const i = this.items.findIndex((x) => x.status === 'failed');
		if (i < 0) return this.items.some((x) => x.status === 'pending') ? 'pending' : 'done';
		for (const item of this.items.slice(i)) {
			item.status = 'waiting';
			item.error = undefined;
		}
		return this.runFrom(i);
	}

	// Runs the steps in order from `from`, stopping at the first one that does not reach `done`. A pending step is
	// never resent: a second createLOAN while the first one's result is unknown would open two loans.
	private async runFrom(from: number): Promise<'done' | 'failed' | 'pending'> {
		for (let i = from; i < this.items.length; i++) {
			const item = this.items[i];
			if (wallet.sender !== this.sender) {
				item.status = 'failed';
				item.error = 'Wallet changed; start again';
				return 'failed';
			}
			item.status = 'confirm';
			try {
				const sent = await this.sender.send(item.step, (id) => {
					item.status = 'submitted';
					item.id = id;
				});
				item.status = 'done';
				item.url = sent.url;
				this.results.push(sent);
			} catch (e) {
				if (e instanceof StepPendingError) {
					item.status = 'pending';
					item.id = e.id;
					item.url = e.url;
					return 'pending';
				}
				item.status = 'failed';
				item.error = rejectedInWallet(e) ? 'Rejected in wallet' : shortMessage(e);
				return 'failed';
			}
		}
		return 'done';
	}
}

const GENERIC_RPC_ERROR = 'An unknown RPC error occurred.'; // viem's summary when it has nothing better

const rejectedInWallet = (e: unknown): boolean =>
	e instanceof UserRejectedRequestError || (e instanceof Error && /reject/i.test(e.message));

// viem's shortMessage is a generic summary ("An unknown RPC error occurred."); `details` carries the reason the
// wallet or node actually gave. `message` repeats the whole call, so it is the last resort.
function shortMessage(e: unknown): string {
	if (!(e instanceof Error)) return String(e);
	const detail = 'details' in e && typeof e.details === 'string' ? e.details : '';
	const summary = 'shortMessage' in e && typeof e.shortMessage === 'string' ? e.shortMessage : '';
	if (summary && summary !== GENERIC_RPC_ERROR) return summary;
	return detail || summary || e.message;
}
