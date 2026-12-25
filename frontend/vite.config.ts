import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  base: '/app/',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    outDir: '../admin-server/src/main/resources/static/app',
    emptyOutDir: true,
    sourcemap: false,
    target: ['es2022', 'chrome111', 'edge111', 'firefox113', 'safari16.4'],
    cssTarget: ['chrome111', 'edge111', 'firefox113', 'safari16.4'],
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        experimentalMinChunkSize: 10_240,
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (!norm.includes('/node_modules/')) return undefined;
          if (norm.includes('/chart.js/') || norm.includes('/react-chartjs-2/') || norm.includes('/@kurkle/')) {
            return 'charts';
          }
          if (norm.includes('/@tanstack/')) return 'query';
          if (norm.includes('/tailwind-merge/') || norm.includes('/clsx/') || norm.includes('/sonner/')) {
            return 'ui-vendor';
          }
          if (
            norm.includes('/react-router') ||
            norm.includes('/react-dom/') ||
            norm.includes('/react/') ||
            norm.includes('/scheduler/')
          ) {
            return 'vendor';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8080',
      '/login': 'http://localhost:8080',
      '/logout': 'http://localhost:8080',
      '/webjars': 'http://localhost:8080',
      '/vendor': 'http://localhost:8080',
      '/runs': 'http://localhost:8080',
      '/scripts': 'http://localhost:8080',
      '/schedule': 'http://localhost:8080',
      '/settings': 'http://localhost:8080',
    },
  },
});
