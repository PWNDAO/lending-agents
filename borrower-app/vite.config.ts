import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			adapter: adapter({ fallback: '200.html' }),
			paths: { base: '/borrow' }
		})
	],
	server: {
		fs: { allow: ['..'] }, // imports ../deployments, ../borrower-kit/abi.json, ../scripts/lib/loan-math.mjs
		proxy: { '/borrow/data': 'http://localhost:8402' } // the gateway during `npm run dev`
	},
	test: { include: ['src/**/*.test.ts'], environment: 'node' }
});
