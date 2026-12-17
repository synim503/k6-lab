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
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (norm.includes('node_modules')) {
            if (norm.includes('chart.js') || norm.includes('react-chartjs-2')) return 'charts';
            if (norm.includes('lucide-react')) return 'icons';
            if (norm.includes('@tanstack/react-query') || norm.includes('sonner')) return 'query-ui';
            if (norm.includes('react-router') || norm.includes('react-dom') || norm.includes('/react/')) return 'vendor';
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
