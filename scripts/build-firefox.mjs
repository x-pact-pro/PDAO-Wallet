import { build } from 'vite'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { assertProviderConformance } from './provider-conformance-gate.mjs'
import { GCP_WALLET_API_RELEASE_ORIGIN, validateWalletApiReleaseOrigin } from './wallet-api-release-config.mjs'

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
for (const filename of ['manifest.json', 'open-wallet.js', 'auth-callback.js']) {
  await copyFile(new URL(`../platforms/firefox/${filename}`, import.meta.url), new URL(filename, output))
}
const firefoxManifest = JSON.parse(await readFile(new URL('manifest.json', output), 'utf8'))
// Share the reviewed provider and approval implementation with Chrome.
// Firefox runs it as an event-page module instead of a service worker.
for (const filename of ['dapp-protocol.mjs', 'dapp-provider-content.js', 'dapp-provider-main.js']) {
  await copyFile(new URL(`../platforms/chrome/${filename}`, import.meta.url), new URL(filename, output))
}
await copyFile(new URL('../platforms/chrome/open-wallet.js', import.meta.url), new URL('dapp-background.mjs', output))
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
firefoxManifest.version = process.env.PDAO_RELEASE_VERSION || packageJson.version
if (validateWalletApiReleaseOrigin(process.env.PDAO_WALLET_API_RELEASE_ORIGIN)) {
  const permission = `${GCP_WALLET_API_RELEASE_ORIGIN}/*`
  if (!firefoxManifest.host_permissions.includes(permission)) firefoxManifest.host_permissions.push(permission)
}
await writeFile(new URL('manifest.json', output), `${JSON.stringify(firefoxManifest, null, 2)}\n`)
const icons = new URL('icons/', output)
await mkdir(icons, { recursive: true })
for (const filename of ['pdao-16.png', 'pdao-32.png', 'pdao-48.png', 'pdao-128.png']) {
  await copyFile(new URL(`../public/icons/${filename}`, import.meta.url), new URL(filename, icons))
}
