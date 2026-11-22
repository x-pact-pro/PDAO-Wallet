import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { LOCAL_VOICE_APP_ORIGIN, LOCAL_VOICE_GATEWAY_ORIGIN } from './voice-local-dev.ts'

// Public application identifiers only. AWS uses its normal server-side credential chain.
// Do not accept tokens, wallet keys or alternative remote gateway URLs through this helper.
const root = fileURLToPath(new URL('../', import.meta.url))
if (Number(process.versions.node.split('.')[0]) < 26) throw new Error('Local voice requires Node.js 26 or newer')
process.env.PDAO_VOICE_LOCAL_DEV = '1'

let gateway, frontend, stopping = false
async function stop(code = 0) {
  if (stopping) return
  stopping = true
  gateway?.kill('SIGTERM')
  await frontend?.close()
  process.exitCode = code
}
process.once('SIGINT', () => { void stop() })
process.once('SIGTERM', () => { void stop() })

try {
  frontend = await createServer({ root, configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)) })
  // Reserve the exact Auth0 callback origin before starting a second service.
  await frontend.listen()
  gateway = spawn(process.execPath, ['server.mjs'], {
    cwd: fileURLToPath(new URL('../backend/voice/', import.meta.url)),
    env: {
      ...process.env,
      AUTH_ISSUER: 'https://dev-xojmajo443e15z7n.us.auth0.com/',
      AUTH_AUDIENCE: 'https://wallet.privatedao.org/api',
      VOICE_ALLOWED_ORIGINS: [LOCAL_VOICE_APP_ORIGIN,
        ...(process.env.PDAO_VOICE_ANDROID_USB_QA === '1' ? ['https://localhost'] : [])].join(','),
      VOICE_LOCAL_DEV: '1',
      VOICE_PORT: '8787',
      AWS_REGION: 'us-east-1',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  gateway.once('error', () => {
    console.error('Local voice gateway could not start')
    void stop(1)
  })
  gateway.once('exit', () => { if (!stopping) void stop(1) })
  console.log(`Wallet local QA: ${LOCAL_VOICE_APP_ORIGIN}`)
  console.log(`Voice gateway: ${LOCAL_VOICE_GATEWAY_ORIGIN}; real Auth0 and AWS are required`)
} catch {
  console.error('Local voice startup failed; check dependencies and that ports 5173 and 8787 are available')
  await stop(1)
}
