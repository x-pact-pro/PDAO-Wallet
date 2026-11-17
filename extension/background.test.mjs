import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('./background.js', import.meta.url), 'utf8')
function setup() {
  let listener
  const chrome = { runtime: { onMessage: { addListener(fn) { listener = fn } } } }
  vm.runInNewContext(source, { chrome, URL, Date, Map, Set, Error }, { timeout: 1000 })
  function request(origin, method, options = {}) {
    let response
    listener({ type: 'PDAO_RPC', id: 'test-id', method, origin: options.claimedOrigin ?? origin }, {
      url: options.senderUrl ?? origin + '/dapp',
    }, value => { response = value })
    return response
  }
  return request
}
test('rejects untrusted origins and spoofed origin', () => {
  const rpc = setup()
  assert.equal(rpc('https://safe.example', 'eth_requestAccounts', { claimedOrigin: 'https://evil.example' }).error.code, 4100)
  assert.equal(rpc('http://safe.example', 'eth_requestAccounts').error.code, 4100)
  assert.equal(rpc('https://safe.example', 'eth_requestAccounts', { senderUrl: 'data:text/html,x' }).error.code, 4100)
})
test('rejects malformed requests', () => {
  const rpc = setup()
  assert.equal(rpc('https://safe.example', 12).error.code, -32600)
  assert.equal(rpc('https://safe.example', 'x'.repeat(81)).error.code, -32600)
})
test('never returns account, signs, sends, or claims a chain without approval', () => {
  const rpc = setup()
  for (const method of ['eth_requestAccounts','eth_accounts','personal_sign','eth_signTypedData_v4','eth_sendTransaction','wallet_switchEthereumChain']) {
    const response = rpc('https://safe.example', method)
    assert.equal(response.error.code, 4100, method)
    assert.equal(response.result, undefined)
  }
  assert.equal(rpc('https://another.example', 'eth_chainId').error.code, 4900)
})
test('enforces per-origin request rate limit', () => {
  const rpc = setup()
  for (let i = 0; i < 8; i++) assert.equal(rpc('https://rate.example', 'eth_accounts').error.code, 4100)
  assert.equal(rpc('https://rate.example', 'eth_accounts').error.code, 4290)
  assert.equal(rpc('https://other.example', 'eth_accounts').error.code, 4100)
})
