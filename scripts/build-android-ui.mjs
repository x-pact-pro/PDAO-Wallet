import { build } from 'vite'
import { fileURLToPath } from 'node:url'

await build({
  root: fileURLToPath(new URL('../', import.meta.url)),
  base: '/assets/',
  resolve: { alias: [{ find: /^\.\/auth$/, replacement: fileURLToPath(new URL('../src/platform/androidAuth.ts', import.meta.url)) }] },
  build: { outDir: 'platforms/android/app/src/main/assets', sourcemap: false, emptyOutDir: true },
  plugins: [{ name: 'android-local-assets', transformIndexHtml: html => html.replace('src="/runtime-config.js"', 'src="/assets/runtime-config.js"') }],
})
