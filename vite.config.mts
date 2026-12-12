import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('./apps/desktop/renderer/', import.meta.url)),
  base: './',
  build: {
    outDir: fileURLToPath(new URL('./dist/apps/desktop/renderer/', import.meta.url)),
    emptyOutDir: true,
    // Keep even the small Manrope subsets on the local font-src origin.
    assetsInlineLimit: file => file.endsWith('.woff2') ? false : undefined,
    rolldownOptions: { checks: { moduleLevelDirective: false } },
  },
});
