import { defineConfig } from 'vite';

// Builds the standalone headless Node library bundle alongside the web SPA in `dist/`,
// so published installs (`npx frogsprite run ...` or `import { createFrogsprite } from 'frogsprite'`)
// work without shipping `src/`.
export default defineConfig({
	build: {
		outDir: 'dist',
		emptyOutDir: false,
		target: 'node22',
		lib: {
			entry: 'src/lib/headless.ts',
			formats: ['es'],
			fileName: () => 'headless.js'
		},
		rollupOptions: {
			external: [/^node:/]
		}
	}
});
