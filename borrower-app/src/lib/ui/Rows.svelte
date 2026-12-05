<script lang="ts">
	let { rows }: { rows: { k: string; v: string }[] } = $props();
</script>

<dl class="rows">
	{#each rows as r (r.k)}
		<div><dt>{r.k}</dt><dd>{r.v}</dd></div>
	{/each}
</dl>
