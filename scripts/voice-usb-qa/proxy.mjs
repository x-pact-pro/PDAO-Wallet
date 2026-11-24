import { createServer } from 'node:https'
import { request as upstreamRequest } from 'node:http'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** TLS terminates on loopback only. No access/header/body logging or token storage. */
export function createUsbVoiceProxy({ directory, upstreamPort = 8787 }) {
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) throw Error('Invalid local gateway port')
  const connections = new Set()
  const valid = (req, socket = false) => req.headers.origin === 'https://localhost' &&
    req.headers.host === `localhost:${server.address()?.port}` &&
    (socket ? req.method === 'GET' && req.url === '/v1/voice'
      : ['POST', 'OPTIONS'].includes(req.method) && req.url === '/v1/voice/tickets')
  const upstreamOptions = req => ({
    hostname: '127.0.0.1', port: upstreamPort, method: req.method, path: req.url,
    headers: { ...req.headers, host: `127.0.0.1:${upstreamPort}` }, timeout: 15_000,
  })
  const server = createServer({
    key: readFileSync(join(directory, 'server-key.pem')),
    cert: readFileSync(join(directory, 'server.pem')),
    minVersion: 'TLSv1.2', requestTimeout: 15_000, headersTimeout: 10_000,
  }, (req, res) => {
    if (!valid(req)) { res.writeHead(403).end(); req.resume(); return }
    if (Number(req.headers['content-length'] || 0) > 8192) { res.writeHead(413).end(); req.resume(); return }
    const upstream = upstreamRequest(upstreamOptions(req), reply => {
      res.writeHead(reply.statusCode || 502, reply.headers)
      reply.pipe(res)
    })
    upstream.on('timeout', () => upstream.destroy())
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
    req.on('aborted', () => upstream.destroy())
    res.on('close', () => upstream.destroy())
    let bytes = 0
    req.on('data', chunk => {
      bytes += chunk.length
      if (bytes > 8192) { upstream.destroy(); req.destroy(); res.destroy() }
    })
    req.pipe(upstream)
  })
  server.maxConnections = 16
  server.maxHeadersCount = 32
  server.on('connection', socket => {
    connections.add(socket)
    socket.on('close', () => connections.delete(socket))
  })
  server.on('tlsClientError', () => {}) // Never log a request or its auth material.
  server.on('upgrade', (req, socket, head) => {
    if (!valid(req, true)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return }
    const upstream = upstreamRequest(upstreamOptions(req))
    upstream.on('timeout', () => upstream.destroy())
    upstream.on('error', () => socket.destroy())
    upstream.on('response', reply => {
      reply.resume()
      socket.end(`HTTP/1.1 ${reply.statusCode || 502} Rejected\r\nConnection: close\r\n\r\n`)
    })
    upstream.on('upgrade', (reply, remote, remoteHead) => {
      upstream.setTimeout(0)
      const headers = reply.rawHeaders.reduce((lines, value, index, all) =>
        index % 2 ? lines : `${lines}${value}: ${all[index + 1]}\r\n`, '')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers}\r\n`)
      if (head.length) remote.write(head)
      if (remoteHead.length) socket.write(remoteHead)
      socket.on('error', () => remote.destroy())
      remote.on('error', () => socket.destroy())
      socket.on('close', () => remote.destroy())
      remote.on('close', () => socket.destroy())
      socket.pipe(remote).pipe(socket)
    })
    socket.on('close', () => upstream.destroy())
    upstream.end()
  })
  return {
    server,
    async close() {
      for (const socket of connections) socket.destroy()
      await new Promise(resolveClose => server.close(resolveClose))
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.PDAO_VOICE_ANDROID_USB_QA !== '1' || process.argv.length !== 3) {
    throw Error('Usage: PDAO_VOICE_ANDROID_USB_QA=1 node scripts/voice-usb-qa/proxy.mjs <private-cert-directory>')
  }
  const proxy = createUsbVoiceProxy({ directory: resolve(process.argv[2]) })
  proxy.server.listen(9443, '127.0.0.1', () => console.log('USB voice QA TLS proxy ready on 127.0.0.1:9443'))
  proxy.server.on('error', () => { console.error('USB voice QA proxy could not bind its loopback port'); process.exitCode = 1 })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void proxy.close() })
}
