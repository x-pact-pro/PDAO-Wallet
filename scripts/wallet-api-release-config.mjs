import { lstat, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

export const GCP_WALLET_API_RELEASE_ORIGIN = 'https://unified-pdao-gateway-a5j8coow.uc.gateway.dev'

const overlay = `\n// PDAO explicit GCP read-only candidate configuration.\nwindow.PDAO_CONFIG = Object.freeze({ ...window.PDAO_CONFIG, walletApi: Object.freeze({ ...window.PDAO_CONFIG.walletApi, alchemyEvmTradeRpc: false, jupiterTradeRpc: false, jupiterTradeRpcPublic: false, jupiterApi: false, jupiterApiPublic: false, origin: ${JSON.stringify(GCP_WALLET_API_RELEASE_ORIGIN)} }) });\n`

export function validateWalletApiReleaseOrigin(origin) {
  if (!origin) return false
  if (origin !== GCP_WALLET_API_RELEASE_ORIGIN) {
    throw new Error('PDAO_WALLET_API_RELEASE_ORIGIN must be the exact reviewed GCP Gateway origin')
  }
  return true
}

export async function emitWalletApiReleaseConfig(outDir, origin) {
  if (!validateWalletApiReleaseOrigin(origin)) return 'not-configured'
  const output = resolve(outDir, 'pdao-config.js')
  const stat = await lstat(output)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Wallet API candidate build requires a regular emitted pdao-config.js')
  const original = await readFile(output, 'utf8')
  if (original.endsWith(overlay)) return 'unchanged'
  await writeFile(output, original + overlay)
  return 'emitted'
}

/** Opt-in modifies emitted candidate assets only; checked-in production config remains AWS. */
export function walletApiReleaseConfigPlugin(origin) {
  let outDir
  return {
    name: 'pdao-gcp-wallet-api-candidate-config',
    apply: 'build',
    configResolved(config) {
      validateWalletApiReleaseOrigin(origin)
      outDir = resolve(config.root, config.build.outDir)
    },
    async writeBundle() {
      await emitWalletApiReleaseConfig(outDir, origin)
    },
  }
}
