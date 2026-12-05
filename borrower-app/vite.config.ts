import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

// Two builds, one config. Both use hash routing, because the file build cannot change the URL path.
//   npm run build       hosted: served by the gateway at /borrow, split bundles so WalletConnect stays lazy
//   npm run build:file  one index.html with every asset inlined (kit's bundleStrategy 'inline'), to open from disk
export default defineConfig(({ mode }) => {
	const file = mode === 'file';
	return {
		plugins: [
			sveltekit({
				compilerOptions: {
					// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
					runes: ({ filename }) =>
						filename.split(/[/\\]/).includes('node_modules') ? undefined : true
				},
				adapter: adapter({ fallback: file ? 'index.html' : '200.html' }),
				paths: file ? { relative: true } : { base: '/borrow' },
				// A local file cannot push a history entry with a different path (origin null), so the route comes
				// from the hash: index.html#/offer/24. Hash routing also rules out page options, hence no +layout.ts.
				router: { type: 'hash' },
				output: { bundleStrategy: file ? 'inline' : 'split' }
			})
		],
		server: {
			fs: { allow: ['..'] } // imports ../deployments, ../borrower-kit/abi.json, ../scripts/lib/loan-math.mjs
		},
		test: { include: ['src/**/*.test.ts'], environment: 'node' }
	};
});
