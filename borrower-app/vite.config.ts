import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

// Two builds from one config:
//   npm run build        hosted: served by the gateway under /borrow, offers from /borrow/data
//   npm run build:local  (mode "file") a folder to open from disk or from any static host: no base path, relative assets,
//                        offers read straight from HCS and verified in the browser (see src/lib/offers.ts)
export default defineConfig(({ mode }) => {
	const local = mode === 'file';
	return {
		plugins: [
			sveltekit({
				compilerOptions: {
					// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
					runes: ({ filename }) =>
						filename.split(/[/\\]/).includes('node_modules') ? undefined : true
				},
				adapter: adapter({ fallback: local ? 'index.html' : '200.html' }),
				paths: local ? { relative: true } : { base: '/borrow' }
			})
		],
		server: {
			fs: { allow: ['..'] }, // imports ../deployments, ../borrower-kit/abi.json, ../scripts/lib/loan-math.mjs
			proxy: { '/borrow/data': 'http://localhost:8402' } // the gateway during `npm run dev`
		},
		test: { include: ['src/**/*.test.ts'], environment: 'node' }
	};
});
