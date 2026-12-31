import react from '@vitejs/plugin-react'
import { readFileSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { defineConfig, searchForWorkspaceRoot } from 'vite'
import { localVoiceDevPlugin } from './scripts/voice-local-dev.ts'
import { voiceReleaseConfigPlugin } from './scripts/voice-release-config.ts'
import { walletApiReleaseConfigPlugin } from './scripts/wallet-api-release-config.mjs'
import { webTagManagerPlugin } from './scripts/web-tag-manager.mjs'

// https://vite.dev/config/
export default defineConfig({
  base: process.env.PDAO_GITHUB_PAGES === '1' ? '/PDAO-Wallet-Experience/' : '/',
  server: {
    // Git worktrees share the canonical node_modules directory through a symlink.
    // Allow that resolved directory so Vite can serve imported font assets in dev.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), realpathSync(new URL('./node_modules', import.meta.url))] },
  },
  resolve: {
    alias: [
      { find: /^@lightprotocol\/hasher\.rs$/, replacement: '@lightprotocol/hasher.rs/slim' },
    ],
  },
  plugins: [react(), localVoiceDevPlugin(process.env.PDAO_VOICE_LOCAL_DEV === '1'),
    voiceReleaseConfigPlugin(process.env.PDAO_VOICE_RELEASE_ORIGIN),
    walletApiReleaseConfigPlugin(process.env.PDAO_WALLET_API_RELEASE_ORIGIN),
    webTagManagerPlugin(), {
      name: 'spr-hosted-bootstrap',
      apply: 'build',
      transform(code, id) {
        if (!id.endsWith('.js') || !code.includes('light_wasm_hasher_bg.wasm') &&
          !code.includes('hasher_wasm_simd_bg.wasm')) return
        const rewritten = code.replace(
          /new URL\((['"])(light_wasm_hasher_bg|hasher_wasm_simd_bg)\.wasm\1,\s*import\.meta\.url\)/g,
          (_match, quote, name) => `new URL(/* @vite-ignore */ ${quote}${name}.wasm${quote}, import.meta.url)`,
        )
        return rewritten === code ? undefined : rewritten
      },
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'spr-prover/sandbox.bin',
          source: readFileSync(new URL('./public/spr-prover/sandbox.html', import.meta.url)) })
        // @lightprotocol/hasher.rs resolves these relative to its emitted JS
        // chunks. Vite cannot discover the package's computed WASM URLs, so
        // publish the pinned binaries beside those chunks explicitly.
        const hasherAssets = [
          ['light_wasm_hasher_bg.wasm', 1_990_996, 'f845fad50c34b4630e72521712335c309f760c10bdf91db49016ee310b25d5f0'],
          ['hasher_wasm_simd_bg.wasm', 1_282_379, 'e4fd61543f3d35a5f913d65bbb181fafee833415b8c0cfa8c4390314ee8df431'],
        ] as const
        for (const [name, expectedSize, expectedHash] of hasherAssets) {
          const source = readFileSync(new URL(`./node_modules/@lightprotocol/hasher.rs/dist/${name}`, import.meta.url))
          const digest = createHash('sha256').update(source).digest('hex')
          if (source.byteLength !== expectedSize || digest !== expectedHash) {
            this.error(`Pinned privacy prover asset changed: ${name}`)
          }
          this.emitFile({ type: 'asset', fileName: `assets/${name}`, source })
        }
      },
    }, {
      name: 'walletconnect-pay-browser',
      enforce: 'pre',
      transform(code, id) {
        if (!/[\\/]@walletconnect[\\/]pay[\\/]dist[\\/]index\.js$/.test(id)) return
        // Pin both network bridges and supply the Buffer required by the 1.1.1 WASM bootstrap.
        const scoped = code.replace('r(t).fetch(r(e))', 'walletConnectPaySdkFetch(r(e))').replace('fetch(r(t))', 'walletConnectPaySdkFetch(r(t))')
        if (scoped.split('walletConnectPaySdkFetch(').length !== 3) this.error('Review the pinned WalletConnect Pay SDK network bridges.')
        const transport = fileURLToPath(new URL('./src/lib/walletConnectPay.ts', import.meta.url))
        return `import { Buffer } from 'buffer/';\nimport { walletConnectPaySdkFetch } from ${JSON.stringify(transport)};\n${scoped}`
      },
    }],
  optimizeDeps: {
    exclude: ['@walletconnect/pay'],
    include: ['@walletconnect/pay > brotli/decompress'],
  },
  build: {
    sourcemap: false,
    target: 'es2022',
    rolldownOptions: {
      output: {
        codeSplitting: {
          maxSize: 3_500_000,
          groups: [
            { name: 'walletconnect-pay-sdk', test: /node_modules[\\/](?:@walletconnect[\\/]pay|brotli)[\\/]/, priority: 37, includeDependenciesRecursively: false },
            { name: 'privacy-rings', test: /node_modules[\\/](?:@heliuslabs[\\/]spr|@lightprotocol[\\/]hasher\.rs|@phala[\\/]dcap-qvl)[\\/]/, priority: 36, maxSize: 3_500_000, includeDependenciesRecursively: false },
            { name: 'mobile-wallet', test: /node_modules[\\/](?:@solana-mobile[\\/]|@solana[\\/]wallet-standard-chains[\\/]|@wallet-standard[\\/]wallet[\\/]|lit[\\/]|qrcode[\\/])/, priority: 35 },
            { name: 'react-core', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: 'auth0', test: /node_modules[\\/]@auth0[\\/]/, priority: 25 },
            { name: 'icons', test: /node_modules[\\/]lucide-react[\\/]/, priority: 20 },
          ],
        },
      },
    },
  },
  worker: {
    format: 'es',
    rolldownOptions: {
      output: {
        codeSplitting: {
          maxSize: 3_500_000,
          groups: [
            { name: 'privacy-worker-provider', test: /node_modules[\\/](?:@heliuslabs[\\/]spr|@lightprotocol[\\/]hasher\.rs|@phala[\\/]dcap-qvl)[\\/]/, priority: 10, maxSize: 3_500_000, includeDependenciesRecursively: false },
          ],
        },
      },
    },
  },
})
