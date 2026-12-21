import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { webcrypto } from 'node:crypto'
import test from 'node:test'

test('Android document reply channel resolves and rejects the matching provider request', async () => {
  const requests = []
  const bridge = { postMessage(value) { requests.push(JSON.parse(value)) } }
  const window = { pdaoDappBridge: bridge, addEventListener() {}, dispatchEvent() {} }
  runInNewContext(readFileSync(new URL('../android/app/src/main/assets/pdao-dapp-provider.js', import.meta.url), 'utf8'), {
    window, crypto: webcrypto, CustomEvent: class {}, Uint8Array,
    btoa: value => Buffer.from(value, 'binary').toString('base64'),
    atob: value => Buffer.from(value, 'base64').toString('binary'), setTimeout() {},
  })
  assert.equal(typeof bridge.onmessage, 'function')
  const pending = window.ethereum.request({ method: 'eth_requestAccounts' })
  bridge.onmessage({ data: 'not JSON' })
  bridge.onmessage({ data: JSON.stringify({ id: 'unrelated', result: ['wrong account'] }) })
  assert.equal((await window.ethereum.request({ method: 'eth_accounts' })).length, 0)
  const account = '0x1111111111111111111111111111111111111111'
  bridge.onmessage({ data: JSON.stringify({ id: requests[0].id, result: [account] }) })
  assert.deepEqual(Array.from(await pending), [account])
  const rejected = window.solana.connect()
  bridge.onmessage({ data: JSON.stringify({ id: requests[1].id, error: { code: 4001, message: 'Rejected' } }) })
  await assert.rejects(rejected, error => error.code === 4001)
  assert.equal(window.solana.isConnected, false)
})
