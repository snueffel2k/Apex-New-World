import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    sourcemap: false,
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
    },
  },
  server: {
    allowedHosts: true,
    hmr: false,
    ws: false,
    watch:
      process.env.DISABLE_HMR === 'true'
        ? null
        : {
            ignored: ['**/data/**', '**/dist/**'],
          },
  },
});
