import preact from '@preact/preset-vite';
import { loadEnv, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vitest/config';

const BASE_CONNECT_SRC = "connect-src 'self' blob: data:";

/**
 * The Google Drive build (Firebase Hosting) uploads straight from the browser to the Drive API,
 * so its CSP has to allow that one host. Every other build keeps the fully local `connect-src`.
 */
function driveCsp(enabled: boolean): Plugin {
  return {
    name: 'quire-drive-csp',
    transformIndexHtml(html) {
      if (!enabled) return html;
      if (!html.includes(BASE_CONNECT_SRC)) {
        throw new Error('index.html CSP no longer contains the expected connect-src directive');
      }
      return html.replace(BASE_CONNECT_SRC, `${BASE_CONNECT_SRC} https://www.googleapis.com`);
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  return {
    base: env.VITE_BASE_PATH ?? '/',
    plugins: [
      preact(),
      driveCsp(env.VITE_DRIVE_BACKUP === '1'),
      VitePWA({
        strategies: 'injectManifest',
        srcDir: 'src',
        filename: 'sw.ts',
        registerType: 'prompt',
        injectRegister: false,
        manifest: false,
        injectManifest: {
          globPatterns: ['**/*.{html,js,css,svg,png,webmanifest,wasm}'],
          globIgnores: ['**/pdfium*.wasm', '**/fonts/**'],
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
  };
});
