export const CHAIN_CONFIG = Object.freeze({
  '0x1': Object.freeze({ id: 1, name: 'Ethereum Mainnet', rpc: 'https://ethereum-rpc.publicnode.com' }),
  '0x2105': Object.freeze({ id: 8453, name: 'Base Mainnet', rpc: 'https://base-rpc.publicnode.com' }),
  '0xa4b1': Object.freeze({ id: 42161, name: 'Arbitrum One', rpc: 'https://arbitrum-one-rpc.publicnode.com' }),
  '0x1237': Object.freeze({ id: 4663, name: 'Robinhood Chain', rpc: 'https://rpc.mainnet.chain.robinhood.com' }),
})

export const WALLET_API_ORIGIN = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com'
export const RPC_ORIGINS = Object.freeze([...new Set(Object.values(CHAIN_CONFIG).map(({ rpc }) => `${new URL(rpc).origin}/*`))])
export const DAPP_PROVIDER_OPTIONAL_ORIGINS = Object.freeze([`${WALLET_API_ORIGIN}/*`, ...RPC_ORIGINS])

const readMethods = new Set([
  'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_feeHistory', 'eth_gasPrice',
  'eth_getBalance', 'eth_getBlockByHash', 'eth_getBlockByNumber', 'eth_getCode',
  'eth_getLogs', 'eth_getProof', 'eth_getStorageAt', 'eth_getTransactionByHash',
  'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_maxPriorityFeePerGas',
])

const providerMethods = new Set(['eth_accounts', 'eth_chainId', 'eth_requestAccounts', 'net_version', 'eth_sendTransaction'])
const solanaWalletMethods = new Set(['pdao_solana_connect', 'pdao_solana_disconnect', 'pdao_solana_sign_message', 'pdao_solana_sign_transaction'])
export const MAX_SOLANA_TRANSACTION_BYTES = 1232
export const MAX_SOLANA_MESSAGE_BYTES = 16_384

export function rpcError(code, message) {
  return { code, message }
}

export function isRpcTokenRequester(sender, extensionId, serviceWorkerUrl) {
  return Boolean(sender && sender.id === extensionId && sender.url === serviceWorkerUrl && sender.tab === undefined)
}

export function extensionRpcEndpoint(chainId) {
  return CHAIN_CONFIG[String(chainId).toLowerCase()]?.rpc
}

export function createDappRpcRelay({ fetchImpl = fetch, getToken, apiOrigin, timeoutMs = 12_000 }) {
  let api
  try { api = new URL(apiOrigin) } catch { /* validated below */ }
  if (typeof fetchImpl !== 'function' || typeof getToken !== 'function' ||
      typeof apiOrigin !== 'string' || api?.protocol !== 'https:' || api.origin !== apiOrigin ||
      api.username || api.password || api.pathname !== '/' || api.search || api.hash) {
    throw new TypeError('A wallet API RPC relay requires fetch, a token provider, and an API origin.')
  }
  let cachedToken
  let tokenExpiresAt = 0
  let tokenRequest

  async function currentToken() {
    if (cachedToken && tokenExpiresAt > Date.now()) return cachedToken
    if (tokenRequest) return tokenRequest
    tokenRequest = Promise.resolve().then(getToken).then((token) => {
      if (typeof token === 'string' && token.length <= 8192 && /^[A-Za-z0-9._~-]+$/.test(token)) {
        cachedToken = token
        tokenExpiresAt = Date.now() + 60_000
        return token
      }
      return undefined
    }).catch(() => undefined).finally(() => { tokenRequest = undefined })
    return tokenRequest
  }

  return async (chainId, request) => {
    const endpoint = extensionRpcEndpoint(chainId)
    if (!endpoint) throw new Error('This network is not enabled in PDAO Wallet.')
    const id = 1
    const body = JSON.stringify({ jsonrpc: '2.0', id, method: request.method, params: request.params })
    const signal = AbortSignal.timeout(timeoutMs)

    try {
      const token = await currentToken()
      if (typeof token === 'string' && token && !/\s/.test(token)) {
        const response = await fetchImpl(`${apiOrigin}/v1/trade/evm-rpc`, {
          method: 'POST',
          headers: {
            accept: 'application/json', 'content-type': 'application/json',
            authorization: `Bearer ${token}`, 'x-pdao-chain-id': String(CHAIN_CONFIG[String(chainId).toLowerCase()].id),
          },
          body, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal,
        })
        if (response.ok) {
          const raw = await readBoundedText(response)
          const result = JSON.parse(raw)
          if (!result || result.jsonrpc !== '2.0' || result.id !== id ||
              Object.hasOwn(result, 'result') === Object.hasOwn(result, 'error')) {
            throw new Error('PDAO could not verify the Alchemy RPC response.')
          }
          if (Object.hasOwn(result, 'error')) {
            const rpcError = result.error
            const error = new Error(Number.isInteger(rpcError?.code) && typeof rpcError?.message === 'string'
              ? rpcError.message.slice(0, 240) : 'The selected EVM network rejected the read request.')
            if (Number.isInteger(rpcError?.code)) error.code = rpcError.code
            error.providerRpcError = true
            throw error
          }
          if (request.method === 'eth_chainId' && result.result !== chainId) {
            throw new Error('The Alchemy RPC network did not match the selected chain.')
          }
          return result.result
        }
      }
    } catch (error) {
      if (error?.providerRpcError === true) throw error
      // Authentication, API availability, and unsupported-method errors use the
      // same constrained read-only fallback as an Alchemy transport failure.
    }

    const response = await fetchImpl(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error('The selected EVM network could not answer the request.')
    const result = JSON.parse(await readBoundedText(response))
    if (!result || result.jsonrpc !== '2.0' || result.id !== id ||
        Object.hasOwn(result, 'result') === Object.hasOwn(result, 'error')) {
      throw new Error('PDAO could not verify the EVM RPC response.')
    }
    if (Object.hasOwn(result, 'error')) {
      const rpcError = result.error
      if (Number.isInteger(rpcError?.code) && typeof rpcError?.message === 'string' && rpcError.message.length <= 240) {
        const error = new Error(rpcError.message)
        error.code = rpcError.code
        error.providerRpcError = true
        throw error
      }
      throw new Error('The selected EVM network rejected the read request.')
    }
    if (request.method === 'eth_chainId' && result.result !== chainId) {
      throw new Error('The selected EVM network did not match the selected chain.')
    }
    return result.result
  }
}

async function readBoundedText(response) {
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > 1_048_576) {
    await response.body?.cancel()
    throw new Error('The selected EVM network returned an oversized response.')
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 1_048_576) {
        await reader.cancel()
        throw new Error('The selected EVM network returned an oversized response.')
      }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder().decode(bytes)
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

export function decodeCanonicalBase64(value, maxBytes) {
  if (typeof value !== 'string' || !value || value.length > Math.ceil(maxBytes / 3) * 4 + 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return undefined
  try {
    const binary = atob(value)
    if (!binary.length || binary.length > maxBytes) return undefined
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
    if (btoa(binary) !== value) return undefined
    return bytes
  } catch { return undefined }
}

export function validateSolanaWalletRequest(method, params) {
  if (!solanaWalletMethods.has(method) || !Array.isArray(params)) return undefined
  if (method === 'pdao_solana_connect' || method === 'pdao_solana_disconnect') {
    return params.length === 0 ? Object.freeze({ method, params: [] }) : undefined
  }
  if (method === 'pdao_solana_sign_message') {
    if (params.length !== 2 || !isSolanaAddress(params[0]) || !decodeCanonicalBase64(params[1], MAX_SOLANA_MESSAGE_BYTES)) return undefined
    return Object.freeze({ method, params: [params[0], params[1]] })
  }
  if (params.length !== 3 || !isSolanaAddress(params[0]) || params[1] !== 'solana:mainnet' ||
      !decodeCanonicalBase64(params[2], MAX_SOLANA_TRANSACTION_BYTES)) return undefined
  return Object.freeze({ method, params: [params[0], params[1], params[2]] })
}

export function isSolanaAddress(value) {
  return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)
}

export function validateSolanaMessageResult(result, requestedMessage) {
  if (!result || Object.getPrototypeOf(result) !== Object.prototype || Object.keys(result).some(key => !['signedMessage', 'signature'].includes(key)) ||
      result.signedMessage !== requestedMessage || !decodeCanonicalBase64(result.signature, 64)?.length) return false
  return decodeCanonicalBase64(result.signature, 64)?.length === 64
}

function signedTransactionParts(value) {
  const wire = decodeCanonicalBase64(value, MAX_SOLANA_TRANSACTION_BYTES)
  if (!wire || wire.length < 66) return undefined
  let signatureCount = 0
  let shift = 0
  let cursor = 0
  for (; cursor < 3 && cursor < wire.length; cursor++) {
    const byte = wire[cursor]
    signatureCount |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) { cursor++; break }
    shift += 7
  }
  if (!signatureCount || signatureCount > 32 || cursor >= wire.length || cursor + signatureCount * 64 >= wire.length) return undefined
  let nonZeroSignatures = 0
  for (let index = 0; index < signatureCount; index++) {
    const start = cursor + index * 64
    if (wire.subarray(start, start + 64).some(byte => byte !== 0)) nonZeroSignatures++
  }
  if (!nonZeroSignatures) return undefined
  return { wire, signatureCount, messageOffset: cursor + signatureCount * 64 }
}

export function validateSolanaSignedTransaction(value, requestedTransaction) {
  const signed = signedTransactionParts(value)
  const requested = signedTransactionParts(requestedTransaction)
  if (!signed || !requested || signed.signatureCount !== requested.signatureCount) return false
  const signedMessage = signed.wire.subarray(signed.messageOffset)
  const requestedMessage = requested.wire.subarray(requested.messageOffset)
  return signedMessage.length === requestedMessage.length && signedMessage.every((byte, index) => byte === requestedMessage[index])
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
