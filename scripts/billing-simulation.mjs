import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import loopback from '../backend/billing/loopback.cjs'

if (process.env.PDAO_BILLING_SIMULATION !== '1' || process.env.NODE_ENV === 'production') {
  throw new Error('Start with PDAO_BILLING_SIMULATION=1 in development mode.')
}
const { middleware } = loopback.createLoopbackBilling()
const server = await createServer({
  root: fileURLToPath(new URL('../', import.meta.url)), mode: 'development',
  cacheDir: 'node_modules/.vite-billing-simulation',
  define: { 'import.meta.env.PDAO_LOCAL_BILLING': JSON.stringify('1') },
  server: { host: '127.0.0.1', port: 5174, strictPort: true, cors: false },
  plugins: [{ name: 'local-wallet-billing-simulation', apply: 'serve',
    configureServer(dev) { dev.middlewares.use(middleware) },
  }],
})
await server.listen()
console.log(`Billing SIMULATION · ${loopback.origin} · Ask or Bots → Plans and usage`)
