import { build } from 'vite'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { assertProviderConformance } from './provider-conformance-gate.mjs'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const output = new URL('../dist-firefox/', import.meta.url)
assertProviderConformance('firefox')
await build({
  root: projectRoot,
  base: './',
  build: { outDir: fileURLToPath(output), sourcemap: false },
})
// The hosting redirect rule is only for website hosting and is reserved by some
// browser tooling; it has no role in the packaged extension.
for (const filename of ['_redirects', 'service-worker.js', 'site.webmanifest']) {
  await rm(new URL(filename, output), { force: true })
}
await mkdir(output, { recursive: true })
for (const filename of ['manifest.json', 'open-wallet.js']) {
  await copyFile(new URL(`../platforms/firefox/${filename}`, import.meta.url), new URL(filename, output))
}
const icons = new URL('icons/', output)
await mkdir(icons, { recursive: true })
for (const filename of ['pdao-16.png', 'pdao-32.png', 'pdao-48.png', 'pdao-128.png']) {
  await copyFile(new URL(`../public/icons/${filename}`, import.meta.url), new URL(filename, icons))
}
