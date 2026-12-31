import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import http from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const CONTENT_TYPES = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.webp': 'image/webp',
  '.xml': 'application/xml; charset=utf-8',
})

const REWRITES = Object.freeze({
  '/community': '/community.html',
  '/sla': '/sla.html',
  '/support': '/support.html',
  '/whitepaper': '/pdao-wallet-whitepaper.html',
  '/.well-known/oauth-protected-resource': '/.well-known/oauth-protected-resource.json',
})

const EXACT_PLAIN_TEXT = new Set([
  '/api/supply/circulating.txt',
  '/api/supply/total.txt',
])

function responseHeaders(filePath) {
  const basename = filePath.split('/').at(-1)
  const immutable = filePath.includes(`${sep}assets${sep}`) && /-[0-9A-Za-z_-]{8,}\./.test(basename)
  const dynamic = basename === 'index.html' || basename === 'pdao-config.js' || basename === 'site.webmanifest'
  return {
    'cache-control': dynamic ? 'no-store' : immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
    'content-type': CONTENT_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream',
    'cross-origin-opener-policy': 'same-origin',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  }
}

function safeRequestPath(rawUrl) {
  let pathname
  try {
    pathname = decodeURIComponent(new URL(rawUrl || '/', 'http://localhost').pathname)
  } catch {
    return null
  }
  if (pathname.includes('\0') || pathname.split('/').includes('..')) return null
  return pathname
}

async function regularFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

export function createServer(rootDirectory = resolve('dist')) {
  const root = resolve(rootDirectory)
  const rootPrefix = `${root}${sep}`
  return http.createServer(async (request, response) => {
    const method = String(request.method || '').toUpperCase()
    if (!['GET', 'HEAD'].includes(method)) {
      response.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' })
      return response.end()
    }

    const pathname = safeRequestPath(request.url)
    if (pathname === null) {
      response.writeHead(400, { 'cache-control': 'no-store' })
      return response.end()
    }
    if (pathname === '/health') {
      response.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
      return response.end(method === 'HEAD' ? undefined : JSON.stringify({ status: 'ok', service: 'pdao-wallet-web-shadow' }))
    }
    if (pathname.startsWith('/.') && !pathname.startsWith('/.well-known/')) {
      response.writeHead(404, { 'cache-control': 'no-store' })
      return response.end()
    }

    const servedPath = REWRITES[pathname] || pathname
    const requested = resolve(root, `.${servedPath === '/' ? '/index.html' : servedPath}`)
    if (requested !== root && !requested.startsWith(rootPrefix)) {
      response.writeHead(400, { 'cache-control': 'no-store' })
      return response.end()
    }
    const filePath = await regularFile(requested)
      ? requested
      : extname(pathname) ? null : resolve(root, 'index.html')
    if (!filePath || !(await regularFile(filePath))) {
      response.writeHead(404, { 'cache-control': 'no-store' })
      return response.end()
    }

    response.writeHead(200, responseHeaders(filePath))
    if (method === 'HEAD') return response.end()
    if (EXACT_PLAIN_TEXT.has(pathname)) {
      const body = (await readFile(filePath, 'utf8')).trimEnd()
      return response.end(body)
    }
    createReadStream(filePath).on('error', () => response.destroy()).pipe(response)
  })
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  createServer(process.env.PDAO_WEB_ROOT || '/app/dist')
    .listen(Number(process.env.PORT || 8080), '0.0.0.0')
}
