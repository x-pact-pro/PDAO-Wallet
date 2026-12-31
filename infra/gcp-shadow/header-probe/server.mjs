import http from 'node:http'

const ipHeaders = new Set([
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-envoy-external-address',
  'x-real-ip',
])

const server = http.createServer((req, res) => {
  const path = new URL(req.url || '/', 'http://localhost').pathname
  if (req.method !== 'GET' || !['/health', '/probe'].includes(path)) {
    res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    return res.end(JSON.stringify({ error: 'not_found' }))
  }
  const headers = Object.fromEntries(Object.entries(req.headers)
    .filter(([name]) => ipHeaders.has(name.toLowerCase())))
  res.writeHead(200, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify({ status: 'ok', path, headers }))
})

server.listen(Number(process.env.PORT || 8080), '0.0.0.0')
