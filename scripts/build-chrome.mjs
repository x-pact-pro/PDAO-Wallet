import { build } from 'vite'
import { copyFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const output = new URL('../dist-chrome/', import.meta.url)
await build({
  root: projectRoot,
  base: './',
  resolve: { alias: [{ find: /^\.\/auth$/, replacement: fileURLToPath(new URL('../src/platform/chromeAuth.ts', import.meta.url)) }] },
  build: { outDir: fileURLToPath(output), sourcemap: false },
})
await mkdir(output, { recursive: true })
for (const filename of ['manifest.json', 'open-wallet.js']) {
  await copyFile(new URL(`../platforms/chrome/${filename}`, import.meta.url), new URL(filename, output))
}
