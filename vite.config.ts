import preact from '@preact/preset-vite';
import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? '/',
  plugins: [
    preact(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'prompt',
      injectRegister: false,
      manifest: false,
      injectManifest: {
        globPatterns: ['**/*.{html,js,css,svg,png,webmanifest,wasm}'],
        // sqlite3-worker1 / opfs-async-proxy are emitted by the sqlite-wasm package but never loaded:
        // storage.worker uses the SAH-pool VFS, and the proxy VFS needs COOP/COEP headers.
        globIgnores: [
          '**/pdfium*.wasm',
          '**/fonts/**',
          '**/sqlite3-worker1-*.js',
          '**/sqlite3-opfs-async-proxy-*.js',
          // Install dialog: loaded on demand in a browser tab, never by the installed app.
          '**/pwa-install*.js',
        ],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
      },
    }),
  ],
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm', '@embedpdf/pdfium'],
  },
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.ts'],
  },
});
