export const CHAIN_CONFIG = Object.freeze({
  '0x1': Object.freeze({ id: 1, name: 'Ethereum Mainnet', rpc: 'https://ethereum-rpc.publicnode.com' }),
  '0x2105': Object.freeze({ id: 8453, name: 'Base Mainnet', rpc: 'https://base-rpc.publicnode.com' }),
  '0xa4b1': Object.freeze({ id: 42161, name: 'Arbitrum One', rpc: 'https://arbitrum-one-rpc.publicnode.com' }),
  '0x1237': Object.freeze({ id: 4663, name: 'Robinhood Chain', rpc: 'https://rpc.mainnet.chain.robinhood.com' }),
})

export const RPC_ORIGINS = Object.freeze([...new Set(Object.values(CHAIN_CONFIG).map(({ rpc }) => `${new URL(rpc).origin}/*`))])

const readMethods = new Set([
  'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_feeHistory', 'eth_gasPrice',
  'eth_getBalance', 'eth_getBlockByHash', 'eth_getBlockByNumber', 'eth_getCode',
  'eth_getLogs', 'eth_getProof', 'eth_getStorageAt', 'eth_getTransactionByHash',
  'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_maxPriorityFeePerGas',
])

const providerMethods = new Set(['eth_accounts', 'eth_chainId', 'eth_requestAccounts', 'net_version', 'eth_sendTransaction'])

export function rpcError(code, message) {
  return { code, message }
}

export function extensionRpcEndpoint(chainId) {
  return CHAIN_CONFIG[String(chainId).toLowerCase()]?.rpc
}

export function pageScope(sender, extensionId) {
  if (!sender || sender.id !== extensionId || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
      typeof sender.documentId !== 'string' || !sender.documentId || typeof sender.url !== 'string') return undefined
  let url
  try { url = new URL(sender.url) } catch { return undefined }
  if (!['http:', 'https:'].includes(url.protocol) || isPdaoHost(url.hostname)) return undefined
  return Object.freeze({ tabId: sender.tab.id, documentId: sender.documentId, origin: url.origin })
}

export function isPdaoHost(hostname) {
  const host = String(hostname).toLowerCase()
  return host === 'pdaowallet.com' || host.endsWith('.pdaowallet.com')
}

export function samePageScope(a, b) {
  return Boolean(a && b && a.tabId === b.tabId && a.documentId === b.documentId && a.origin === b.origin)
}

export function scopeKey(scope) {
  return `${scope.tabId}:${scope.documentId}:${scope.origin}`
}

export function parsePageRequest(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).some((key) => !['method', 'params'].includes(key)) ||
      typeof value.method !== 'string' || value.method.length > 80) return undefined
  const params = value.params === undefined ? [] : value.params
  if (!Array.isArray(params) || params.length > 8) return undefined
  let encoded
  try { encoded = JSON.stringify(params) } catch { return undefined }
  if (typeof encoded !== 'string' || encoded.length > 65_536) return undefined
  return Object.freeze({ method: value.method, params })
}

export function isKnownProviderMethod(method) {
  return providerMethods.has(method)
}

export function isReadMethod(method) {
  return readMethods.has(method)
}

export function normalizeChainId(value) {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value) || value.length > 10) return undefined
  const chainId = value.toLowerCase()
  return CHAIN_CONFIG[chainId] ? chainId : undefined
}

export function validateNativeTransaction(params, account, chainId) {
  if (!Array.isArray(params) || params.length !== 1) return undefined
  const tx = params[0]
  if (!tx || Object.getPrototypeOf(tx) !== Object.prototype) return undefined
  const keys = Object.keys(tx)
  if (keys.some((key) => !['from', 'to', 'value', 'chainId', 'data'].includes(key)) ||
      typeof tx.from !== 'string' || tx.from.toLowerCase() !== account.toLowerCase() ||
      typeof tx.to !== 'string' || !/^0x[0-9a-f]{40}$/i.test(tx.to) || /^0x0{40}$/i.test(tx.to) ||
      typeof tx.value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(tx.value) || tx.value.length > 66 ||
      BigInt(tx.value) <= 0n || (tx.data !== undefined && tx.data !== '0x') ||
      (tx.chainId !== undefined && normalizeChainId(tx.chainId) !== chainId)) return undefined
  return Object.freeze({ from: tx.from, to: tx.to, value: tx.value, chainId })
}

export function validateRpcCall(method, params) {
  if (!readMethods.has(method) || !Array.isArray(params) || params.length > 8) return false
  try {
    const text = JSON.stringify(params)
    return typeof text === 'string' && text.length <= 65_536
  } catch { return false }
}

export function createScopedApprovalQueue(limit = 12) {
  const entries = new Map()
  return Object.freeze({
    get size() { return entries.size },
    get(id) { return entries.get(id) },
    values() { return [...entries.values()] },
    add(item) {
      if (entries.size >= limit || [...entries.values()].some((current) => scopeKey(current.scope) === scopeKey(item.scope))) return false
      entries.set(item.id, item)
      return true
    },
    take(id) {
      const item = entries.get(id)
      entries.delete(id)
      return item
    },
    cancelScope(scope) {
      const cancelled = []
      for (const [id, item] of entries) {
        if (samePageScope(item.scope, scope)) {
          entries.delete(id)
          cancelled.push(item)
        }
      }
      return cancelled
    },
    cancelTab(tabId) {
      const cancelled = []
      for (const [id, item] of entries) {
        if (item.scope.tabId === tabId) {
          entries.delete(id)
          cancelled.push(item)
        }
      }
      return cancelled
    },
  })
}
