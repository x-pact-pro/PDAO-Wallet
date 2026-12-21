import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import * as protocol from '../platforms/chrome/dapp-protocol.mjs'

const root = new URL('../', import.meta.url)
const read = name => readFileSync(new URL(name, root), 'utf8')

function runtime(os = 'linux') {
  const listeners = []
  const opened = []
  const lifecycle = []
  let toolbar
  const api = {
    action: { onClicked: { addListener(fn) { toolbar = fn } } },
    tabs: {
      create: async options => { opened.push(options); return { id: opened.length + 100 } },
      get: async () => { throw Error('Tab closed') },
      onRemoved: { addListener() {} },
    },
    runtime: {
      id: 'pdao-test', getURL: path => `moz-extension://pdao-test/${path.replace(/^\//, '')}`,
      getPlatformInfo: async () => ({ os }),
      onMessage: { addListener(fn) { listeners.push(fn) } },
      onInstalled: { addListener(fn) { lifecycle.push(fn) } },
      onStartup: { addListener(fn) { lifecycle.push(fn) } },
      sendMessage: async () => undefined,
    },
  }
  const context = { ...protocol, URL, Set, Map, Number, Object, Promise, crypto, fetch,
    setTimeout: () => 1, clearTimeout() {}, chrome: api, browser: api }
  runInNewContext(read('platforms/firefox/open-wallet.js'), context)
  runInNewContext(read('platforms/chrome/open-wallet.js').replace(/^import\s*\{[\s\S]*?\}\s*from\s*'\.\/dapp-protocol\.mjs'\s*/, ''), context)
  const sender = { id: api.runtime.id, frameId: 0, url: api.runtime.getURL('index.html'), tab: { id: 99 } }
  function dispatch(message, from = sender) {
    return new Promise((resolve, reject) => {
      for (const listener of listeners) {
        try {
          const returned = listener(message, from, resolve)
          if (returned && typeof returned.then === 'function') returned.then(resolve, reject)
        } catch (error) { reject(error) }
      }
    })
  }
  return { api, opened, lifecycle, toolbar: (...args) => toolbar(...args), dispatch, listeners }
}

test('Firefox declares per-site injection and loads the shared approval backend', () => {
  const manifest = JSON.parse(read('platforms/firefox/manifest.json'))
  assert.ok(manifest.permissions.includes('activeTab'))
  assert.ok(manifest.optional_permissions.includes('scripting'))
  assert.equal(manifest.background.type, 'module')
  assert.ok(manifest.background.scripts.includes('dapp-background.mjs'))
  assert.ok(!manifest.host_permissions.includes('<all_urls>'))
  for (const name of ['dapp-protocol.mjs', 'dapp-provider-content.js', 'dapp-provider-main.js', 'dapp-background.mjs']) {
    assert.ok(read('scripts/build-firefox.mjs').includes(name), `Missing packaged ${name}`)
  }
})

test('Firefox toolbar preserves the source tab in the wallet opener', async () => {
  const app = runtime()
  await app.toolbar({ id: 7, windowId: 3 })
  assert.equal(app.opened[0].openerTabId, 7)
  assert.equal(app.opened[0].windowId, 3)
  for (const callback of app.lifecycle) assert.doesNotThrow(callback)
})

test('Firefox Android toolbar opens without the unsupported openerTabId', async () => {
  const app = runtime('android')
  app.api.tabs.create = async options => {
    assert.equal('openerTabId' in options, false)
    app.opened.push(options)
    return { id: 101 }
  }
  await app.toolbar({ id: 7, windowId: 3 })
  assert.equal(app.opened.length, 1)
  assert.equal(app.opened[0].url, 'moz-extension://pdao-test/index.html')
})

test('Auth0 callback listener leaves provider, token and approval replies unclaimed', () => {
  const app = runtime()
  for (const type of ['PDAO_DAPP_GET_QUEUE', 'PDAO_DAPP_DECIDE', 'PDAO_DAPP_GET_RPC_TOKEN']) {
    assert.equal(app.listeners[0]({ type }, {}), undefined)
  }
})

test('Firefox queues an external account request and returns the UI rejection', async () => {
  const app = runtime()
  const request = app.dispatch({ type: 'PDAO_DAPP_PAGE_REQUEST', request: { method: 'eth_requestAccounts', params: [] } }, {
    id: app.api.runtime.id, frameId: 0, tab: { id: 7 }, documentId: 'document-1', url: 'https://dapp.example/',
  })
  const queue = await app.dispatch({ type: 'PDAO_DAPP_GET_QUEUE' })
  assert.equal(queue.ok, true)
  assert.equal(queue.items.length, 1)
  assert.equal(queue.items[0].origin, 'https://dapp.example')
  assert.equal(app.opened[0].url, 'moz-extension://pdao-test/index.html#dapp-approval')
  assert.equal((await app.dispatch({ type: 'PDAO_DAPP_DECIDE', id: queue.items[0].id, action: 'reject' })).ok, true)
  assert.equal((await request).error.code, 4001)
  assert.equal((await app.dispatch({ type: 'PDAO_DAPP_GET_QUEUE' })).items.length, 0)
})

test('Firefox rejects subframe or documentless requests before showing approval', async () => {
  const app = runtime()
  for (const change of [{ frameId: 1 }, { documentId: undefined }, { id: 'another-extension' }]) {
    const response = await app.dispatch({ type: 'PDAO_DAPP_PAGE_REQUEST', request: { method: 'eth_requestAccounts', params: [] } }, {
      id: app.api.runtime.id, frameId: 0, tab: { id: 7 }, documentId: 'document-1', url: 'https://dapp.example/', ...change,
    })
    assert.equal(response.error.code, 4100)
  }
  assert.equal(app.opened.length, 0)
})
