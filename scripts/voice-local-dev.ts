import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Plugin } from 'vite'

export const LOCAL_VOICE_APP_ORIGIN = 'http://localhost:5173'
export const LOCAL_VOICE_GATEWAY_ORIGIN = 'http://127.0.0.1:8787'

/** Serve an opt-in development overlay; never write the release runtime config. */
export function localVoiceDevPlugin(enabled: boolean): Plugin {
  return {
    name: 'pdao-local-voice',
    apply: (_, environment) => enabled && environment.command === 'serve' && !environment.isPreview,
    config(config) {
      if ((config.server?.host !== undefined && config.server.host !== 'localhost') ||
          (config.server?.port !== undefined && config.server.port !== 5173) ||
          config.server?.strictPort === false || (config.base !== undefined && config.base !== '/') ||
          config.publicDir === false) {
        throw new Error('Local voice requires localhost:5173, strictPort, base / and the public runtime config')
      }
      return { server: { host: 'localhost', port: 5173, strictPort: true } }
    },
    configResolved(config) {
      if (config.server.host !== 'localhost' || config.server.port !== 5173 || !config.server.strictPort ||
          config.base !== '/' || !config.publicDir) {
        throw new Error('Local voice requires localhost:5173, strictPort, base / and the public runtime config')
      }
    },
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        if (request.url?.split('?')[0] !== '/pdao-config.js') return next()
        if (request.headers.host !== 'localhost:5173') {
          response.writeHead(403).end()
          return
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405, { Allow: 'GET, HEAD' }).end()
          return
        }
        try {
          const original = await readFile(join(server.config.publicDir, 'pdao-config.js'), 'utf8')
          const overlay = `\nwindow.PDAO_CONFIG = Object.freeze({ ...window.PDAO_CONFIG, voice: Object.freeze({ ...window.PDAO_CONFIG.voice, origin: ${JSON.stringify(LOCAL_VOICE_GATEWAY_ORIGIN)} }) });\n`
          response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
          response.end(request.method === 'HEAD' ? undefined : original + overlay)
        } catch {
          // A missing/unreadable release config must never become an incomplete working configuration.
          response.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
          response.end('Local voice runtime configuration is unavailable')
        }
      })
    },
  }
}
