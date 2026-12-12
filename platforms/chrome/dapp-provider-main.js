(() => {
  const bridgeName = 'pdao:dapp-provider:v1'
  const marker = '__pdaoDappProviderV1'
  if (window[marker]) return
  Object.defineProperty(window, marker, { value: true, configurable: false })

  const listeners = new Map()
  const standardListeners = new Set()
  const pending = new Map()
  const requestTimeoutMs = 5 * 60_000 + 5_000
  let chainId = '0x1'
  let accounts = []
  let nextId = 0
  const info = Object.freeze({
    uuid: crypto.randomUUID(),
    name: 'PDAO Wallet',
    icon: 'https://pdaowallet.com/icons/pdao-128.png',
    rdns: 'org.privatedao.wallet',
  })
  const icon = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#141116"/><path d="M18 49V24c0-9 6-15 15-15 10 0 16 7 16 16S42 41 31 41h-4v8zM27 32h5c5 0 8-3 8-7s-3-8-8-8-8 3-8 8v7z" fill="#ef3340"/></svg>')}`
  const solanaAccountFeatures = Object.freeze([
    'standard:connect', 'standard:disconnect', 'standard:events', 'solana:signMessage', 'solana:signTransaction',
  ])
  let solanaAccount

  function decodeBase64(value) {
    const binary = atob(value)
    return Uint8Array.from(binary, character => character.charCodeAt(0))
  }

  function encodeBase64(value) {
    let binary = ''
    for (const byte of value) binary += String.fromCharCode(byte)
    return btoa(binary)
  }

  function decodeBase58(value) {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
    const bytes = [0]
    for (const character of value) {
      let carry = alphabet.indexOf(character)
      if (carry < 0) throw new Error('PDAO returned an invalid Solana address.')
      for (let index = 0; index < bytes.length; index++) {
        carry += bytes[index] * 58
        bytes[index] = carry & 255
        carry >>= 8
      }
      while (carry) { bytes.push(carry & 255); carry >>= 8 }
    }
    for (let index = 0; index < value.length - 1 && value[index] === '1'; index++) bytes.push(0)
    const result = Uint8Array.from(bytes.reverse())
    if (result.length !== 32) throw new Error('PDAO returned an invalid Solana public key.')
    return result
  }

  function notifyStandardAccounts() {
    const properties = solanaAccount ? { accounts: [solanaAccount] } : { accounts: [] }
    for (const listener of standardListeners) {
      try { listener(properties) } catch { /* A dApp listener cannot interrupt wallet state changes. */ }
    }
    window.dispatchEvent(new CustomEvent('wallet-standard:change', { detail: properties }))
  }

  const solanaWallet = Object.freeze({
    get version() { return '1.0.0' },
    get name() { return 'PDAO Wallet' },
    get icon() { return icon },
    get chains() { return Object.freeze(['solana:mainnet']) },
    get accounts() { return solanaAccount ? Object.freeze([solanaAccount]) : Object.freeze([]) },
    get features() {
      return Object.freeze({
        'standard:connect': Object.freeze({ version: '1.0.0', connect: async (options = {}) => {
          if (options?.silent === true && !solanaAccount) return { accounts: [] }
          if (solanaAccount && options?.silent === true) return { accounts: [solanaAccount] }
          const result = await request({ method: 'pdao_solana_connect', params: [] })
          if (!result || typeof result.address !== 'string') throw new Error('PDAO did not return a Solana account.')
          return { accounts: [solanaAccount] }
        } }),
        'standard:disconnect': Object.freeze({ version: '1.0.0', disconnect: async () => {
          await request({ method: 'pdao_solana_disconnect', params: [] })
        } }),
        'standard:events': Object.freeze({ version: '1.0.0', on: (event, listener) => {
          if (event !== 'change' || typeof listener !== 'function') return () => {}
          standardListeners.add(listener)
          return () => standardListeners.delete(listener)
        } }),
        'solana:signMessage': Object.freeze({ version: '1.0.0', signMessage: async (...inputs) => {
          if (!solanaAccount) throw new Error('Connect PDAO Wallet before signing a message.')
          if (inputs.length !== 1 || inputs[0]?.account?.address !== solanaAccount.address ||
              !(inputs[0]?.message instanceof Uint8Array) || inputs[0].message.byteLength > 16384) {
            throw new Error('PDAO received an unsupported Solana message request.')
          }
          const message = inputs[0].message.slice()
          const result = await request({ method: 'pdao_solana_sign_message', params: [solanaAccount.address, encodeBase64(message)] })
          return [{ signedMessage: decodeBase64(result.signedMessage), signature: decodeBase64(result.signature), signatureType: 'ed25519' }]
        } }),
        'solana:signTransaction': Object.freeze({ version: '1.0.0', supportedTransactionVersions: Object.freeze(['legacy', 0]), signTransaction: async (...inputs) => {
          if (!solanaAccount) throw new Error('Connect PDAO Wallet before signing a transaction.')
          if (inputs.length !== 1 || inputs[0]?.account?.address !== solanaAccount.address ||
              !(inputs[0]?.transaction instanceof Uint8Array) || inputs[0].transaction.byteLength > 1232 ||
              (inputs[0]?.chain !== undefined && inputs[0].chain !== 'solana:mainnet')) {
            throw new Error('PDAO received an unsupported Solana transaction request.')
          }
          const result = await request({ method: 'pdao_solana_sign_transaction', params: [
            solanaAccount.address, 'solana:mainnet', encodeBase64(inputs[0].transaction),
          ] })
          return [{ signedTransaction: decodeBase64(result.signedTransaction) }]
        } }),
      })
    },
  })

  function registerWithApp(api) {
    if (!api || typeof api.register !== 'function') return
    try { api.register(solanaWallet) } catch { /* Retry registration when the standard app announces itself again. */ }
  }

  window.addEventListener('wallet-standard:app-ready', event => registerWithApp(event.detail))
  window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', {
    detail: register => { if (register && typeof register.register === 'function') register.register(solanaWallet) },
  }))

  function notify(event, ...args) {
    for (const listener of listeners.get(event) ?? []) {
      try { listener(...args) } catch { /* Dapp listeners cannot interrupt wallet message delivery. */ }
    }
  }

  function emit(type, detail) {
    window.dispatchEvent(new CustomEvent(type, { detail, bubbles: false }))
  }

  function request(input) {
    if (!input || typeof input !== 'object' || typeof input.method !== 'string' || input.method.length > 80) {
      return Promise.reject(Object.assign(new Error('Invalid provider request.'), { code: -32600 }))
    }
    const params = input.params === undefined ? [] : input.params
    if (!Array.isArray(params)) return Promise.reject(Object.assign(new Error('Provider params must be an array.'), { code: -32602 }))
    const id = `pdao-${++nextId}-${crypto.randomUUID()}`
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id)
        reject(Object.assign(new Error('PDAO Wallet did not answer this request in time.'), { code: 4900 }))
      }, requestTimeoutMs)
      pending.set(id, { resolve, reject, method: input.method, timeout })
      try {
        window.postMessage({ channel: bridgeName, kind: 'request', id, request: { method: input.method, params } }, location.origin)
      } catch (error) {
        pending.delete(id)
        reject(Object.assign(new Error('Provider request could not be serialized.'), { code: -32602, cause: error }))
      }
    })
  }

  const provider = Object.freeze({
    isPDAO: true,
    get chainId() { return chainId },
    get networkVersion() { return String(Number(BigInt(chainId))) },
    get selectedAddress() { return accounts[0] ?? null },
    request,
    enable() { return request({ method: 'eth_requestAccounts' }) },
    on(event, listener) {
      if (typeof event !== 'string' || typeof listener !== 'function') return this
      const group = listeners.get(event) ?? new Set()
      group.add(listener); listeners.set(event, group)
      return this
    },
    removeListener(event, listener) {
      listeners.get(event)?.delete(listener)
      return this
    },
    once(event, listener) {
      if (typeof listener !== 'function') return this
      const once = (...args) => { this.removeListener(event, once); listener(...args) }
      return this.on(event, once)
    },
  })

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || !event.data || event.data.channel !== bridgeName) return
    if (event.data.kind === 'response' && typeof event.data.id === 'string') {
      const item = pending.get(event.data.id)
      if (!item) return
      pending.delete(event.data.id)
      clearTimeout(item.timeout)
      if (event.data.error && typeof event.data.error === 'object') {
        item.reject(Object.assign(new Error(String(event.data.error.message ?? 'Wallet request failed.')), { code: event.data.error.code }))
        return
      }
      if (item.method === 'eth_chainId' && typeof event.data.result === 'string') chainId = event.data.result
      if (item.method === 'eth_requestAccounts' && Array.isArray(event.data.result)) {
        accounts = event.data.result.filter((account) => typeof account === 'string' && /^0x[0-9a-f]{40}$/i.test(account))
        notify('accountsChanged', accounts.slice())
        if (typeof event.data.chainId === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(event.data.chainId)) {
          const changed = chainId !== event.data.chainId
          chainId = event.data.chainId
          if (changed) notify('chainChanged', chainId)
        }
      }
      if (item.method === 'eth_chainId') notify('chainChanged', chainId)
      if (item.method === 'pdao_solana_connect' && event.data.result?.address) {
        solanaAccount = Object.freeze({
          address: event.data.result.address, publicKey: decodeBase58(event.data.result.address), chains: Object.freeze(['solana:mainnet']),
          features: solanaAccountFeatures,
        })
        notifyStandardAccounts()
      }
      if (item.method === 'pdao_solana_disconnect' && event.data.result?.disconnected) {
        solanaAccount = undefined
        notifyStandardAccounts()
      }
      item.resolve(event.data.result)
    } else if (event.data.kind === 'event' && typeof event.data.event === 'string') {
      if (event.data.event === 'accountsChanged' && Array.isArray(event.data.data)) accounts = event.data.data.slice()
      if (event.data.event === 'chainChanged' && typeof event.data.data === 'string') chainId = event.data.data
      notify(event.data.event, event.data.data)
    }
  })

  function announce() {
    window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }))
  }
  window.addEventListener('eip6963:requestProvider', announce)
  announce()

  const current = window.ethereum
  if (current === undefined) {
    Object.defineProperty(window, 'ethereum', { value: provider, configurable: true, enumerable: false, writable: false })
    window.dispatchEvent(new Event('ethereum#initialized'))
  } else if (Array.isArray(current?.providers) && !current.providers.some((item) => item?.isPDAO === true)) {
    try { current.providers.push(provider) } catch { /* EIP-6963 discovery remains available if the legacy list is immutable. */ }
  }
})()
