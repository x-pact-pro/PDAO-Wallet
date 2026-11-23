import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { localVoiceDevPlugin } from './scripts/voice-local-dev.ts'
import { voiceReleaseConfigPlugin } from './scripts/voice-release-config.ts'

// https://vite.dev/config/
export default defineConfig({
  base: process.env.PDAO_GITHUB_PAGES === '1' ? '/PDAO-Wallet-Experience/' : '/',
  plugins: [react(), localVoiceDevPlugin(process.env.PDAO_VOICE_LOCAL_DEV === '1'),
    voiceReleaseConfigPlugin(process.env.PDAO_VOICE_RELEASE_ORIGIN), {
      name: 'spr-hosted-bootstrap',
      apply: 'build',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'spr-prover/sandbox.bin',
          source: readFileSync(new URL('./public/spr-prover/sandbox.html', import.meta.url)) })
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
          groups: [
            { name: 'walletconnect-pay-sdk', test: /node_modules[\\/](?:@walletconnect[\\/]pay|brotli)[\\/]/, priority: 37, includeDependenciesRecursively: false },
            { name: 'privacy-rings', test: /node_modules[\\/](?:@heliuslabs[\\/]spr|@lightprotocol[\\/]hasher\.rs|@phala[\\/]dcap-qvl)[\\/]/, priority: 36, includeDependenciesRecursively: false },
            { name: 'mobile-wallet', test: /node_modules[\\/](?:@solana-mobile[\\/]|@solana[\\/]wallet-standard-chains[\\/]|@wallet-standard[\\/]wallet[\\/]|lit[\\/]|qrcode[\\/])/, priority: 35 },
            { name: 'react-core', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: 'auth0', test: /node_modules[\\/]@auth0[\\/]/, priority: 25 },
            { name: 'icons', test: /node_modules[\\/]lucide-react[\\/]/, priority: 20 },
            { name: 'vendor', test: /node_modules[\\/]/, priority: 10 },
          ],
        },
      },
    },
  },
})
