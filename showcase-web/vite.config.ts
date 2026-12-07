import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  esbuild: {
    jsx: 'automatic',
  },
  optimizeDeps: {
    exclude: ['web-tree-sitter'],
  },
  build: {
    chunkSizeWarningLimit: 6500,
    rollupOptions: {
      output: {
        manualChunks: {
          tiktoken: ['js-tiktoken'],
          diffzip: ['diff', 'jszip'],
        },
      },
    },
  },
});
