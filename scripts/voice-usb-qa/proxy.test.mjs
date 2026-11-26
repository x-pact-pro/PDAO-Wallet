import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { request } from 'node:https'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { X509Certificate } from 'node:crypto'
import { createQaCertificates, qaNetworkSecurityXml } from './certificates.mjs'
import { createUsbVoiceProxy } from './proxy.mjs'

const require = createRequire(new URL('../../backend/voice/package.json', import.meta.url))
const { WebSocket, WebSocketServer } = require('ws')

test('fresh host-scoped CA, real TLS validation and proxy preserve native identity headers and PCM', { timeout: 60_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pdao-usb-proxy-test-'))
  let proxy, upstream, wss, ws
  t.after(async () => {
    ws?.terminate()
    if (wss) for (const client of wss.clients) client.terminate()
    if (proxy) await proxy.close()
    if (upstream) {
      upstream.closeAllConnections()
      await new Promise(resolve => upstream.close(resolve))
    }
    rmSync(directory, { recursive: true, force: true })
  })
  const certs = createQaCertificates(join(directory, 'certificates'))
  const ca = readFileSync(certs.ca)
  assert.equal(statSync(certs.key).mode & 0o777, 0o600)
  assert.equal(statSync(certs.caKey).mode & 0o777, 0o600)
  assert.equal(new X509Certificate(ca).ca, true)
  const leaf = new X509Certificate(readFileSync(certs.cert))
  assert.equal(leaf.checkHost('localhost'), 'localhost')
  assert.equal(leaf.checkHost('wallet.privatedao.org'), undefined)
  assert.equal(leaf.checkIP('127.0.0.1'), undefined)
  assert.match(qaNetworkSecurityXml, /<domain includeSubdomains="false">localhost<\/domain>/)
  assert.doesNotMatch(qaNetworkSecurityXml, /debug-overrides|src="user"/)
  assert.equal((qaNetworkSecurityXml.match(/cleartextTrafficPermitted="true"/g) || []).length, 1)
  assert.match(qaNetworkSecurityXml, /<domain-config cleartextTrafficPermitted="true">\s*<domain includeSubdomains="false">127\.0\.0\.1<\/domain>\s*<\/domain-config>/)
  t.diagnostic('Fresh certificate and host-scoped trust verified')

  const observations = []
  upstream = createServer((req, res) => {
    observations.push({ method: req.method, url: req.url, origin: req.headers.origin, authorization: req.headers.authorization })
    assert.equal(req.headers.origin, 'https://localhost')
    req.resume()
    res.writeHead(201, { 'content-type': 'application/json', 'access-control-allow-origin': 'https://localhost' })
    res.end('{"ticket":"synthetic-transport-fixture-only"}')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  wss = new WebSocketServer({ noServer: true, handleProtocols: protocols => protocols.has('pdao.voice.v1') && 'pdao.voice.v1' })
  upstream.on('upgrade', (req, socket, head) => {
    assert.equal(req.headers.origin, 'https://localhost')
    assert.equal(req.headers['sec-websocket-protocol'], 'pdao.voice.v1,pdao.ticket.synthetic')
    wss.handleUpgrade(req, socket, head, ws => ws.on('message', (data, binary) => ws.send(data, { binary })))
  })
  proxy = createUsbVoiceProxy({ directory: join(directory, 'certificates'), upstreamPort: upstream.address().port })
  proxy.server.listen(0, '127.0.0.1')
  await once(proxy.server, 'listening')
  const port = proxy.server.address().port
  function call(extra = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ hostname: 'localhost', family: 4, port, ca,
        method: 'POST', path: '/v1/voice/tickets',
        headers: { Origin: 'https://localhost', Authorization: 'Bearer synthetic-only' }, ...extra }, res => {
        const chunks = []
        res.on('data', bytes => chunks.push(bytes))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }))
      })
      req.on('error', reject)
      req.end()
    })
  }
  await assert.rejects(call({ ca: undefined }), /certificate|verify/i)
  await assert.rejects(call({ servername: 'wallet.privatedao.org' }), /altnames|hostname|certificate/i)
  assert.equal(observations.length, 0)
  assert.equal((await call({ headers: { Origin: 'https://attacker.example' } })).status, 403)
  assert.equal((await call({ path: '/v1/voice/tickets?token=not-allowed' })).status, 403)
  assert.equal(observations.length, 0)
  t.diagnostic('Untrusted certificate, wrong hostname and wrong origin rejected')
  const response = await call()
  assert.equal(response.status, 201)
  assert.equal(observations.length, 1)
  assert.equal(observations[0].authorization, 'Bearer synthetic-only')
  t.diagnostic('Synthetic authenticated ticket request forwarded')
  ws = new WebSocket(`wss://localhost:${port}/v1/voice`, ['pdao.voice.v1', 'pdao.ticket.synthetic'],
    { ca, family: 4, headers: { Origin: 'https://localhost' } })
  await once(ws, 'open')
  t.diagnostic('TLS WebSocket upgraded')
  assert.equal(ws.protocol, 'pdao.voice.v1')
  const received = once(ws, 'message')
  const pcm = Buffer.from([0, 1, 0, 2, 0, 3])
  ws.send(pcm)
  const [echo, binary] = await received
  assert.equal(binary, true)
  assert.deepEqual(echo, pcm)
  t.diagnostic('Binary PCM frame returned unchanged')
  ws.close()
  await once(ws, 'close')
  const second = createQaCertificates(join(directory, 'second'))
  assert.notEqual(new X509Certificate(readFileSync(second.ca)).fingerprint256, new X509Certificate(ca).fingerprint256)
})

test('build helper contains no handset operation or private certificate copy into resources', () => {
  const source = readFileSync(new URL('./build.mjs', import.meta.url), 'utf8')
  assert.match(source, /cpSync\(certificates\.ca,/)
  assert.doesNotMatch(source, /cpSync\(certificates\.(?:key|caKey),/)
  assert.doesNotMatch(source, /await run\(['"]adb|spawn\(['"]adb/)
  assert.match(source, /:app:assembleDebug/)
  assert.match(source, /--offline/)
  assert.match(source, /debug-only\.gradle/)
})
