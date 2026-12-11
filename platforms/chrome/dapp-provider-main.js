(() => {
  const bridgeName = 'pdao:dapp-provider:v1'
  const marker = '__pdaoDappProviderV1'
  if (window[marker]) return
  Object.defineProperty(window, marker, { value: true, configurable: false })

  const listeners = new Map()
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
