<script lang="ts">
	import type { Run, ItemStatus } from '#lib/runner.svelte.js';

	let { run, onrecheck }: { run: Run; onrecheck: () => void } = $props();

	const label = (s: ItemStatus): string =>
		({
			waiting: 'waiting',
			confirm: 'confirm in your wallet',
			submitted: 'submitted',
			done: 'done',
			failed: 'failed',
			pending: 'pending'
		})[s];
</script>

<ol class="plain">
	{#each run.items as item, i (i)}
		<li>
			{item.step.label} — <strong>{label(item.status)}</strong>{#if item.error}<span class="error">: {item.error}</span>{/if}
			{#if item.url}
				<a href={item.url} target="_blank" rel="noreferrer">HashScan</a>
			{/if}
			{#if item.status === 'pending'}
				<div class="muted">Submitted; waiting for Hedera to report the result.</div>
				<button onclick={onrecheck}>Check again</button>
			{/if}
		</li>
	{/each}
</ol>
