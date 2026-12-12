import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url))
const renderer = path('./apps/desktop/renderer/')

export default defineConfig({
  root: renderer,
  define: { __PIPA_PREVIEW_REGION__: JSON.stringify(new Intl.Locale(Intl.DateTimeFormat().resolvedOptions().locale).region ?? '') },
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true, cors: false,
    fs: { allow: [renderer, path('./packages/contracts/'), path('./node_modules/'), path('./scripts/dev-ui/')] },
  },
  resolve: { alias: { '/preview.js': path('./scripts/dev-ui/preview.js') } },
  plugins: [{
    name: 'pi-pa-ui-preview',
    apply: 'serve',
    transformIndexHtml: {
      order: 'pre',
      handler: html => html
        .replace("connect-src 'none'", "connect-src 'self' ws://127.0.0.1:5173")
        .replace('<title>Pi Pa</title>', '<title>Pi Pa · Демо UI</title>')
        .replace('<script type="module" src="/index.tsx">', '<script type="module" src="/preview.js"></script>\n    <script type="module" src="/index.tsx">'),
    },
  }],
})
