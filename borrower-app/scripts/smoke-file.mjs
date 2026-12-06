// Smoke test for the single-file build: copy only index.html somewhere else, open it from file://, and require the
// app shell to render and route. Offers come from a network fetch that --dump-dom does not wait for, so this
// asserts what proves the bundle ran: the header, the nav and the route's own text. Catches a build that silently depends on a sibling asset again.
// Uses --dump-dom, which exits when the page goes idle; a real network fetch (offers from HCS) can outlast that, so
// on a miss it retries with a longer budget rather than reporting a false failure.
// Skips itself when no Chromium is on PATH, so it does not fail on a machine without one.
import { copyFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;
const bundle = join(root, 'build/index.html');
if (!existsSync(bundle)) throw new Error('build/index.html missing: run `npm run build:file` first');

const chromium = ['chromium', 'chromium-browser', 'google-chrome'].find((c) => {
	try {
		execFileSync('which', [c], { stdio: 'ignore' });
		return true;
	} catch {
		return false;
	}
});
if (!chromium) {
	console.log('skipped: no chromium on PATH');
	process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'borrow-smoke-'));
const solo = join(dir, 'borrow.html');
// Only the one file: anything left in build/ would hide a dependency on a sibling asset.
copyFileSync(bundle, solo);

const dump = (budget) =>
	execFileSync(
		chromium,
		['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', `--virtual-time-budget=${budget}`, '--dump-dom', `file://${solo}#/`],
		{ encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120_000, stdio: ['ignore', 'pipe', 'ignore'] }
	);

try {
	let last = '';
	for (const budget of [20_000, 45_000, 60_000]) {
		last = dump(budget);
		if (['Open offers', 'Borrow USDC', 'PWN Borrow'].every((n) => last.includes(n))) {
			console.log(`ok: one file, opened from disk, renders and routes (budget ${budget} ms)`);
			process.exit(0);
		}
	}
	const seen = ['Open offers', 'Borrow USDC', 'PWN Borrow'].filter((n) => !last.includes(n));
	throw new Error(`the single-file build did not render: ${seen.join(', ')} (dom ${last.length} bytes)`);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
