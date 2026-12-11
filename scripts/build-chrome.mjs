import { build } from 'vite'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { assertProviderConformance } from './provider-conformance-gate.mjs'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const output = new URL('../dist-chrome/', import.meta.url)
assertProviderConformance('chrome')
await build({
  root: projectRoot,
  base: './',
  resolve: { alias: [{ find: /^\.\/auth$/, replacement: fileURLToPath(new URL('../src/platform/chromeAuth.ts', import.meta.url)) }] },
  build: { outDir: fileURLToPath(output), sourcemap: false },
})
// Vite copies this web hosting rule from public/. Chrome reserves its filename.
await rm(new URL('_redirects', output), { force: true })
await mkdir(output, { recursive: true })
for (const filename of ['manifest.json', 'open-wallet.js', 'dapp-protocol.mjs', 'dapp-provider-content.js', 'dapp-provider-main.js']) {
  await copyFile(new URL(`../platforms/chrome/${filename}`, import.meta.url), new URL(filename, output))
}
const chromeManifest = JSON.parse(await readFile(new URL('manifest.json', output), 'utf8'))
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
chromeManifest.version = process.env.PDAO_RELEASE_VERSION || packageJson.version
await writeFile(new URL('manifest.json', output), `${JSON.stringify(chromeManifest, null, 2)}\n`)
const icons = new URL('icons/', output)
await mkdir(icons, { recursive: true })
for (const filename of ['pdao-16.png', 'pdao-32.png', 'pdao-48.png', 'pdao-128.png']) {
  await copyFile(new URL(`../public/icons/${filename}`, import.meta.url), new URL(filename, icons))
}
