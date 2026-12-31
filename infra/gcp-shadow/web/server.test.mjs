import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createServer } from './server.mjs'

async function fixture() {
  const root = join(tmpdir(), `pdao-web-shadow-${process.pid}-${crypto.randomUUID()}`)
  await mkdir(join(root, 'assets'), { recursive: true })
  await writeFile(join(root, 'index.html'), '<h1>PDAO Wallet</h1>')
  await writeFile(join(root, 'pdao-wallet-whitepaper.html'), '<h1>PDAO Whitepaper</h1>')
  await writeFile(join(root, 'pdao-config.js'), 'window.PDAO_CONFIG = {}')
  await writeFile(join(root, 'llms.txt'), '# PDAO Wallet')
  await writeFile(join(root, 'sitemap.xml'), '<?xml version="1.0"?><urlset/>')
  await mkdir(join(root, 'api', 'supply'), { recursive: true })
  await writeFile(join(root, 'api', 'supply', 'total.txt'), '958972305.484242\n')
  await writeFile(join(root, 'api', 'supply', 'circulating.txt'), '928972305.484242\n')
  await writeFile(join(root, 'assets', 'app-12345678.js'), 'export {}')
  const server = createServer(root)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return { server, base: `http://127.0.0.1:${address.port}` }
}

test('serves health, SPA routes, and immutable hashed assets', async t => {
  const { server, base } = await fixture()
  t.after(() => server.close())
  const health = await fetch(`${base}/health`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { status: 'ok', service: 'pdao-wallet-web-shadow' })
  const spa = await fetch(`${base}/wallet/portfolio`)
  assert.equal(spa.status, 200)
  assert.match(await spa.text(), /PDAO Wallet/)
  assert.equal((await fetch(`${base}/pdao-config.js`)).headers.get('cache-control'), 'no-store')
  assert.match((await fetch(`${base}/assets/app-12345678.js`)).headers.get('cache-control'), /immutable/)
})

test('serves canonical rewrites and discovery MIME types without SPA fallback', async t => {
  const { server, base } = await fixture()
  t.after(() => server.close())

  const whitepaper = await fetch(`${base}/whitepaper`)
  assert.equal(whitepaper.status, 200)
  assert.equal(whitepaper.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.match(await whitepaper.text(), /PDAO Whitepaper/)

  const llms = await fetch(`${base}/llms.txt`)
  assert.equal(llms.headers.get('content-type'), 'text/plain; charset=utf-8')
  assert.equal(await llms.text(), '# PDAO Wallet')

  const sitemap = await fetch(`${base}/sitemap.xml`)
  assert.equal(sitemap.headers.get('content-type'), 'application/xml; charset=utf-8')
  assert.match(await sitemap.text(), /<urlset\/?>/)

  const total = await fetch(`${base}/api/supply/total.txt`)
  assert.equal(total.headers.get('content-type'), 'text/plain; charset=utf-8')
  assert.equal(await total.text(), '958972305.484242')
  const circulating = await fetch(`${base}/api/supply/circulating.txt`)
  assert.equal(await circulating.text(), '928972305.484242')
})

test('rejects writes, dotfiles, traversal, and missing static files', async t => {
  const { server, base } = await fixture()
  t.after(() => server.close())
  assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 405)
  assert.equal((await fetch(`${base}/.git/config`)).status, 404)
  assert.equal((await fetch(`${base}/missing.js`)).status, 404)
  assert.equal((await fetch(`${base}/%2e%2e/secret.txt`)).status, 404)
  assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400)
})
