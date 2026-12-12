import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('./apps/desktop/renderer/', import.meta.url)),
  base: './',
  build: {
    outDir: fileURLToPath(new URL('./dist/apps/desktop/renderer/', import.meta.url)),
    emptyOutDir: true,
    rolldownOptions: { checks: { moduleLevelDirective: false } },
  },
});
