<script lang="ts">
	import type { Run, ItemStatus } from '#lib/runner.svelte.js';
	import type { Step } from '#lib/steps.js';

	// Before a run starts, `steps` lists the plan; once it starts, `run` reports each step's state.
	let { run, steps = [], onrecheck }: { run: Run | null; steps?: Step[]; onrecheck?: () => void } = $props();

	const TEXT: Record<ItemStatus, string> = {
		waiting: 'Waiting',
		confirm: 'Confirm in wallet',
		submitted: 'Submitted',
		done: 'Done',
		failed: 'Failed',
		pending: 'No result yet'
	};
	const TAG: Record<ItemStatus, string> = {
		waiting: 'tag tag-neutral',
		confirm: 'tag tag-outline',
		submitted: 'tag tag-accent-2',
		done: 'tag tag-accent',
		failed: 'tag tag-failed',
		pending: 'tag tag-outline'
	};

	const items = $derived(run ? run.items : steps.map((step) => ({ step, status: null, error: undefined, url: undefined })));
</script>

<ol>
	{#each items as item, i (i)}
		<li>
			<span class="n">{i + 1}</span>
			<div class="body">
				<span>{item.step.label}</span>
				{#if item.error}<span class="why">{item.error}</span>{/if}
				{#if item.status === 'pending'}
					<span class="why">Submitted; Hedera has not reported the result yet.</span>
					<button class="btn btn-secondary recheck" onclick={onrecheck}>Check again</button>
				{/if}
				{#if item.url}
					<a href={item.url} target="_blank" rel="noreferrer">HashScan</a>
				{/if}
			</div>
			{#if item.status}<span class={TAG[item.status]}>{TEXT[item.status]}</span>{/if}
		</li>
	{/each}
</ol>

<style>
	ol {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	li {
		display: flex;
		align-items: flex-start;
		gap: 12px;
		padding: 11px 0;
		border-top: 1px solid var(--color-divider);
		font-size: 14px;
	}
	.n {
		flex: none;
		width: 24px;
		font-family: var(--font-heading);
		font-weight: 600;
		font-size: 18px;
		line-height: 1.2;
		color: var(--color-accent-700);
	}
	.body {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 4px;
		min-width: 0;
		padding-top: 1px;
	}
	.why {
		font-size: 13px;
		color: var(--color-accent-800);
		overflow-wrap: anywhere;
	}
	.body a {
		font-size: 12px;
	}
	.recheck {
		min-height: 36px;
		margin-top: 2px;
	}
	.tag {
		white-space: nowrap;
	}
</style>
