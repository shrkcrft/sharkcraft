import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@shrkcrft/dashboard-api': resolve(__dirname, '../dashboard-api/src/index.ts'),
      '@shrkcrft/shared/browser': resolve(__dirname, '../shared/src/browser.ts'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 4569,
    strictPort: false,
    proxy: {
      // changeOrigin rewrites Host to the API server's own: it answers only a Host naming itself.
      '/api': { target: 'http://127.0.0.1:4567', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2020',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: undefined,
      },
    },
  },
});
