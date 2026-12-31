import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { build } from 'vite'
import { GCP_WALLET_API_RELEASE_ORIGIN, emitWalletApiReleaseConfig, walletApiReleaseConfigPlugin } from './wallet-api-release-config.mjs'

const original = 'window.PDAO_CONFIG = Object.freeze({ walletApi: Object.freeze({ origin: "https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com", alchemyEvmTradeRpc: true, jupiterTradeRpc: true, jupiterTradeRpcPublic: true, jupiterApi: true, jupiterApiPublic: true, retained: true }) });\n'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pdao-wallet-api-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'public'))
  await writeFile(join(root, 'public/pdao-config.js'), original)
  await writeFile(join(root, 'index.html'), '<!doctype html><script src="/pdao-config.js"></script><p>Wallet API candidate fixture</p>')
  return root
}

test('default build preserves the AWS production configuration byte-for-byte', async t => {
  const root = await fixture(t)
  await build({ root, configFile: false, logLevel: 'silent', plugins: [walletApiReleaseConfigPlugin(undefined)] })
  assert.equal(await readFile(join(root, 'dist/pdao-config.js'), 'utf8'), original)
})

test('explicit GCP candidate changes emitted runtime only and disables write-capable transports', async t => {
  const root = await fixture(t)
  await build({ root, configFile: false, logLevel: 'silent', plugins: [walletApiReleaseConfigPlugin(GCP_WALLET_API_RELEASE_ORIGIN)] })
  const emitted = await readFile(join(root, 'dist/pdao-config.js'), 'utf8')
  const sandbox = { window: {} }
  runInNewContext(emitted, sandbox)
  assert.equal(sandbox.window.PDAO_CONFIG.walletApi.origin, GCP_WALLET_API_RELEASE_ORIGIN)
  assert.equal(sandbox.window.PDAO_CONFIG.walletApi.retained, true)
  for (const flag of ['alchemyEvmTradeRpc', 'jupiterTradeRpc', 'jupiterTradeRpcPublic', 'jupiterApi', 'jupiterApiPublic']) {
    assert.equal(sandbox.window.PDAO_CONFIG.walletApi[flag], false, flag)
  }
  assert.ok(Object.isFrozen(sandbox.window.PDAO_CONFIG.walletApi))
  assert.equal(await readFile(join(root, 'public/pdao-config.js'), 'utf8'), original)
  assert.equal(await emitWalletApiReleaseConfig(join(root, 'dist'), GCP_WALLET_API_RELEASE_ORIGIN), 'unchanged')
})

test('unreviewed release origins fail before changing an existing build', async t => {
  const root = await fixture(t)
  await mkdir(join(root, 'dist'))
  const output = join(root, 'dist/pdao-config.js')
  await writeFile(output, original)
  for (const origin of ['http://unified-pdao-gateway-a5j8coow.uc.gateway.dev', `${GCP_WALLET_API_RELEASE_ORIGIN}/`,
    `${GCP_WALLET_API_RELEASE_ORIGIN}/v1`, `${GCP_WALLET_API_RELEASE_ORIGIN}.evil.invalid`]) {
    await assert.rejects(build({ root, configFile: false, logLevel: 'silent',
      plugins: [walletApiReleaseConfigPlugin(origin)] }), /exact reviewed GCP Gateway origin/)
    assert.equal(await readFile(output, 'utf8'), original)
  }
})

test('configured emitter rejects missing output and symlinks', async t => {
  const root = await fixture(t)
  assert.equal(await emitWalletApiReleaseConfig(join(root, 'missing'), undefined), 'not-configured')
  await assert.rejects(emitWalletApiReleaseConfig(join(root, 'missing'), GCP_WALLET_API_RELEASE_ORIGIN), /ENOENT/)
  await mkdir(join(root, 'dist'))
  await symlink(join(root, 'public/pdao-config.js'), join(root, 'dist/pdao-config.js'))
  await assert.rejects(emitWalletApiReleaseConfig(join(root, 'dist'), GCP_WALLET_API_RELEASE_ORIGIN), /regular emitted/)
})
