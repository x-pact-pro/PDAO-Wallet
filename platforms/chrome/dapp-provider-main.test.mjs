import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

class FakeCustomEvent {
  constructor(type, options = {}) { this.type = type; this.detail = options.detail }
}

class FakeEvent {
  constructor(type) { this.type = type }
}

function browserContext() {
  const callbacks = new Map()
  const messages = []
  const events = []
  const location = { origin: 'https://pump.fun' }
  const window = {
    addEventListener(type, callback) {
      const set = callbacks.get(type) ?? new Set()
      set.add(callback); callbacks.set(type, set)
    },
    dispatchEvent(event) {
      events.push(event)
      for (const callback of callbacks.get(event.type) ?? []) callback(event)
      return true
    },
    postMessage(data) { messages.push(data) },
  }
  const context = { window, location, crypto: globalThis.crypto, Uint8Array, CustomEvent: FakeCustomEvent, Event: FakeEvent, btoa, atob, setTimeout, clearTimeout }
  return {
    context, window, messages, events,
    reply(id, result) {
      window.dispatchEvent({ type: 'message', source: window, origin: location.origin, data: { channel: 'pdao:dapp-provider:v1', kind: 'response', id, result } })
    },
  }
}

function base64(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

describe('Chrome dApp Solana Wallet Standard provider', () => {
  it('registers PDAO and gates connect, message, transaction, and disconnect through the isolated request bridge', async () => {
    const source = await readFile(new URL('./dapp-provider-main.js', import.meta.url), 'utf8')
    const browser = browserContext()
    runInNewContext(source, browser.context)

    const registration = browser.events.find(event => event.type === 'wallet-standard:register-wallet')
    expect(registration).toBeDefined()
    let wallet
    registration.detail({ register(candidate) { wallet = candidate; return () => {} } })
    expect(wallet.name).toBe('PDAO Wallet')
    expect(wallet.chains).toEqual(['solana:mainnet'])
    expect(wallet.accounts).toEqual([])
    expect(wallet.features['solana:signTransaction'].supportedTransactionVersions).toEqual(['legacy', 0])

    let changed
    wallet.features['standard:events'].on('change', event => { changed = event })
    const connect = wallet.features['standard:connect'].connect()
    const connectRequest = browser.messages.at(-1)
    expect(connectRequest.request.method).toBe('pdao_solana_connect')
    const address = '11111111111111111111111111111111'
    browser.reply(connectRequest.id, { address })
    const connected = await connect
    expect(connected.accounts[0].address).toBe(address)
    expect(connected.accounts[0].publicKey).toHaveLength(32)
    expect(changed.accounts[0].address).toBe(address)

    const message = new TextEncoder().encode('Sign in to pump.fun')
    const signMessage = wallet.features['solana:signMessage'].signMessage({ account: connected.accounts[0], message })
    const messageRequest = browser.messages.at(-1)
    expect(messageRequest.request).toEqual({ method: 'pdao_solana_sign_message', params: [address, base64(message)] })
    const signature = new Uint8Array(64).fill(9)
    browser.reply(messageRequest.id, { signedMessage: base64(message), signature: base64(signature) })
    expect(await signMessage).toEqual([{ signedMessage: message, signature, signatureType: 'ed25519' }])

    const transaction = new Uint8Array([1, 2, 3])
    const signTransaction = wallet.features['solana:signTransaction'].signTransaction({ account: connected.accounts[0], transaction })
    const transactionRequest = browser.messages.at(-1)
    expect(transactionRequest.request).toEqual({
      method: 'pdao_solana_sign_transaction', params: [address, 'solana:mainnet', base64(transaction)],
    })
    const signedTransaction = new Uint8Array([4, 5, 6])
    browser.reply(transactionRequest.id, { signedTransaction: base64(signedTransaction) })
    expect(await signTransaction).toEqual([{ signedTransaction }])

    const disconnect = wallet.features['standard:disconnect'].disconnect()
    const disconnectRequest = browser.messages.at(-1)
    browser.reply(disconnectRequest.id, { disconnected: true })
    await disconnect
    expect(wallet.accounts).toEqual([])
    expect(changed.accounts).toEqual([])
  })

  it('does not sign a message unless its account is connected and its request is singular and bounded', async () => {
    const source = await readFile(new URL('./dapp-provider-main.js', import.meta.url), 'utf8')
    const browser = browserContext()
    runInNewContext(source, browser.context)
    const registration = browser.events.find(event => event.type === 'wallet-standard:register-wallet')
    let wallet
    registration.detail({ register(candidate) { wallet = candidate } })
    const account = { address: '11111111111111111111111111111111' }
    await expect(wallet.features['solana:signMessage'].signMessage({ account, message: new Uint8Array([1]) }))
      .rejects.toThrow('Connect PDAO Wallet')
    expect(browser.messages).toHaveLength(0)
  })
})
