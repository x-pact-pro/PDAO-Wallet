import { describe, expect, it } from 'vitest'
import {
  CHAIN_CONFIG, DAPP_PROVIDER_OPTIONAL_ORIGINS, WALLET_API_ORIGIN, createDappRpcRelay, createScopedApprovalQueue,
  decodeCanonicalBase64, extensionRpcEndpoint, isPdaoHost, isRpcTokenRequester, normalizeChainId,
  pageScope, parsePageRequest, scopeKey, validateNativeTransaction, validateRpcCall, validateSolanaMessageResult,
  validateSolanaSignedTransaction, validateSolanaWalletRequest,
} from './dapp-protocol.mjs'

const extensionId = 'abcdefghijklmnopabcdefghijklmnop'
const scope = (tabId, documentId, origin = 'https://pump.fun') => ({ tabId, documentId, origin })
const sender = (overrides = {}) => ({
  id: extensionId, frameId: 0, documentId: 'document-a', tab: { id: 17 },
  url: 'https://pump.fun/swap?token=1', ...overrides,
})

describe('Chrome dApp provider boundary', () => {
  it('accepts only bounded canonical Solana Wallet Standard connect, message, and transaction requests', () => {
    const address = '11111111111111111111111111111111'
    const message = btoa('Sign in to pump.fun')
    const transaction = btoa(String.fromCharCode(...new Uint8Array(128).fill(7)))
    expect(validateSolanaWalletRequest('pdao_solana_connect', [])).toEqual({ method: 'pdao_solana_connect', params: [] })
    expect(validateSolanaWalletRequest('pdao_solana_sign_message', [address, message])).toMatchObject({ method: 'pdao_solana_sign_message' })
    expect(validateSolanaWalletRequest('pdao_solana_sign_transaction', [address, 'solana:mainnet', transaction]))
      .toMatchObject({ method: 'pdao_solana_sign_transaction' })
    expect(validateSolanaWalletRequest('pdao_solana_sign_transaction', [address, 'solana:devnet', transaction])).toBeUndefined()
    expect(validateSolanaWalletRequest('pdao_solana_sign_message', [address, 'not base64'])).toBeUndefined()
    expect(validateSolanaWalletRequest('pdao_solana_sign_transaction', [address, 'solana:mainnet', btoa('x'.repeat(1233))])).toBeUndefined()
    expect(validateSolanaWalletRequest('solana_signTransaction', [transaction])).toBeUndefined()
    expect(decodeCanonicalBase64('YQ==', 8)).toEqual(new Uint8Array([97]))
    expect(decodeCanonicalBase64('YQ', 8)).toBeUndefined()
  })

  it('validates returned Solana signatures against the exact message and transaction size', () => {
    const signedMessage = btoa('exact requested message')
    const signature = btoa(String.fromCharCode(...new Uint8Array(64).fill(4)))
    expect(validateSolanaMessageResult({ signedMessage, signature }, signedMessage)).toBe(true)
    expect(validateSolanaMessageResult({ signedMessage: btoa('different'), signature }, signedMessage)).toBe(false)
    expect(validateSolanaMessageResult({ signedMessage, signature: btoa('short') }, signedMessage)).toBe(false)
    const requested = new Uint8Array(68)
    requested.set([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3])
    const signed = requested.slice()
    signed.fill(7, 1, 65)
    const changedMessage = signed.slice()
    changedMessage[67] = 4
    const oversized = new Uint8Array(1233).fill(1)
    expect(validateSolanaSignedTransaction(btoa(String.fromCharCode(...signed)), btoa(String.fromCharCode(...requested)))).toBe(true)
    expect(validateSolanaSignedTransaction(btoa(String.fromCharCode(...changedMessage)), btoa(String.fromCharCode(...requested)))).toBe(false)
    expect(validateSolanaSignedTransaction(btoa(String.fromCharCode(...signed)), btoa(String.fromCharCode(...new Uint8Array(67))))).toBe(false)
    expect(validateSolanaSignedTransaction(btoa(String.fromCharCode(...oversized)), btoa(String.fromCharCode(...requested)))).toBe(false)
  })

  it('binds approvals to the sender origin, top frame, tab, and document', () => {
    expect(pageScope(sender(), extensionId)).toEqual(scope(17, 'document-a'))
    expect(pageScope(sender({ url: 'https://other.example/app' }), extensionId)).toEqual(scope(17, 'document-a', 'https://other.example'))
    expect(pageScope(sender({ frameId: 2 }), extensionId)).toBeUndefined()
    expect(pageScope(sender({ id: 'other-extension' }), extensionId)).toBeUndefined()
    expect(pageScope(sender({ url: 'chrome-extension://other/index.html' }), extensionId)).toBeUndefined()
    expect(pageScope(sender({ url: 'https://pdaowallet.com/#trade' }), extensionId)).toBeUndefined()
    expect(pageScope(sender({ url: 'http://wallet.pdaowallet.com/' }), extensionId)).toBeUndefined()
    expect(isPdaoHost('pdaowallet.com')).toBe(true)
    expect(isPdaoHost('app.pdaowallet.com')).toBe(true)
    expect(isPdaoHost('pdaowallet.com.attacker.example')).toBe(false)
    expect(scopeKey(scope(17, 'document-a'))).not.toBe(scopeKey(scope(18, 'document-a')))
    expect(scopeKey(scope(17, 'document-a'))).not.toBe(scopeKey(scope(17, 'document-b')))
  })

  it('only releases an Auth0 RPC token to the extension service worker', () => {
    const workerUrl = `chrome-extension://${extensionId}/open-wallet.js`
    expect(isRpcTokenRequester({ id: extensionId, url: workerUrl }, extensionId, workerUrl)).toBe(true)
    expect(isRpcTokenRequester({ id: extensionId, url: workerUrl, tab: { id: 17 } }, extensionId, workerUrl)).toBe(false)
    expect(isRpcTokenRequester({ id: extensionId, url: `chrome-extension://${extensionId}/index.html#dapp-approval` }, extensionId, workerUrl)).toBe(false)
    expect(isRpcTokenRequester({ id: extensionId, url: 'https://pump.fun/' }, extensionId, workerUrl)).toBe(false)
    expect(isRpcTokenRequester({ id: 'other-extension', url: workerUrl }, extensionId, workerUrl)).toBe(false)
  })

  it('requests the authenticated wallet API host alongside the bounded read fallbacks', () => {
    expect(DAPP_PROVIDER_OPTIONAL_ORIGINS).toContain(`${WALLET_API_ORIGIN}/*`)
    expect(DAPP_PROVIDER_OPTIONAL_ORIGINS).toContain('https://ethereum-rpc.publicnode.com/*')
    expect(DAPP_PROVIDER_OPTIONAL_ORIGINS).toContain('https://base-rpc.publicnode.com/*')
    expect(DAPP_PROVIDER_OPTIONAL_ORIGINS).toContain('https://arbitrum-one-rpc.publicnode.com/*')
    expect(DAPP_PROVIDER_OPTIONAL_ORIGINS).toContain('https://rpc.mainnet.chain.robinhood.com/*')
  })

  it('keeps connection approvals isolated and cancels only the navigating document', () => {
    const queue = createScopedApprovalQueue()
    const first = { id: 'one', scope: scope(17, 'doc-a') }
    const otherTab = { id: 'two', scope: scope(18, 'doc-a') }
    const otherDocument = { id: 'three', scope: scope(17, 'doc-b') }
    expect(queue.add(first)).toBe(true)
    expect(queue.add(otherTab)).toBe(true)
    expect(queue.add(otherDocument)).toBe(true)
    expect(queue.add({ id: 'duplicate', scope: scope(17, 'doc-a') })).toBe(false)
    expect(queue.cancelScope(scope(17, 'doc-a'))).toEqual([first])
    expect(queue.values()).toEqual([otherTab, otherDocument])
  })

  it('removes rejected and closed-tab requests before their callback can be reused', () => {
    const queue = createScopedApprovalQueue()
    const rejected = { id: 'reject-me', scope: scope(17, 'doc-a'), sendResponse: (value) => value }
    const closedTab = { id: 'close-me', scope: scope(18, 'doc-a'), sendResponse: (value) => value }
    queue.add(rejected); queue.add(closedTab)
    expect(queue.take(rejected.id)).toBe(rejected)
    expect(queue.get(rejected.id)).toBeUndefined()
    expect(queue.cancelTab(18)).toEqual([closedTab])
    expect(queue.size).toBe(0)
  })

  it('accepts only exact native transfer requests for the approved account and chain', () => {
    const account = '0x1234567890123456789012345678901234567890'
    const transfer = { from: account, to: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd', value: '0xde0b6b3a7640000', chainId: '0x2105' }
    expect(validateNativeTransaction([transfer], account, '0x2105')).toMatchObject(transfer)
    expect(validateNativeTransaction([{ ...transfer, data: '0x' }], account, '0x2105')).toMatchObject(transfer)
    expect(validateNativeTransaction([transfer], '0x9999999999999999999999999999999999999999', '0x2105')).toBeUndefined()
    expect(validateNativeTransaction([{ ...transfer, data: '0x1234' }], account, '0x2105')).toBeUndefined()
    expect(validateNativeTransaction([{ ...transfer, gas: '0x5208' }], account, '0x2105')).toBeUndefined()
    expect(validateNativeTransaction([{ ...transfer, value: '0x0' }], account, '0x2105')).toBeUndefined()
    expect(validateNativeTransaction([{ ...transfer, chainId: '0x1' }], account, '0x2105')).toBeUndefined()
    expect(normalizeChainId('0x999')).toBeUndefined()
  })

  it('maps only supported read RPC chains and blocks signing methods from RPC forwarding', () => {
    expect(extensionRpcEndpoint('0x1')).toBe(CHAIN_CONFIG['0x1'].rpc)
    expect(extensionRpcEndpoint('0x2105')).toBe('https://base-rpc.publicnode.com')
    expect(extensionRpcEndpoint('0x1237')).toBe('https://rpc.mainnet.chain.robinhood.com')
    expect(extensionRpcEndpoint('0x13b2')).toBeUndefined()
    expect(validateRpcCall('eth_call', [{ to: '0x1234' }, 'latest'])).toBe(true)
    expect(validateRpcCall('eth_sendRawTransaction', ['0xdead'])).toBe(false)
    expect(validateRpcCall('personal_sign', ['hello', '0x1234'])).toBe(false)
    expect(validateRpcCall('eth_call', ['x'.repeat(65_537)])).toBe(false)
    expect(parsePageRequest({ method: 'eth_accounts', params: [] })).toEqual({ method: 'eth_accounts', params: [] })
    expect(parsePageRequest({ method: 'eth_sendRawTransaction', params: [], extra: true })).toBeUndefined()
  })

  it('uses the authenticated Alchemy Wallet API before the public read-only fallback', async () => {
    let tokenRequests = 0
    const fetchImpl = async (input, init) => {
      expect(String(input)).toBe('https://wallet-api.example/v1/trade/evm-rpc')
      expect(init.headers.authorization).toBe('Bearer extension-session-token')
      expect(init.headers['x-pdao-chain-id']).toBe('1')
      expect(JSON.parse(init.body)).toEqual({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] })
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' })
    }
    const relay = createDappRpcRelay({ fetchImpl, getToken: async () => { tokenRequests++; return 'extension-session-token' }, apiOrigin: 'https://wallet-api.example' })

    await expect(relay('0x1', { method: 'eth_chainId', params: [] })).resolves.toBe('0x1')
    await expect(relay('0x1', { method: 'eth_chainId', params: [] })).resolves.toBe('0x1')
    expect(tokenRequests).toBe(1)
  })

  it('falls back to the configured public endpoint when no wallet session token is available', async () => {
    const calls = []
    const relay = createDappRpcRelay({
      getToken: async () => undefined,
      apiOrigin: 'https://wallet-api.example',
      fetchImpl: async (input, init) => {
        calls.push([String(input), JSON.parse(init.body)])
        return Response.json({ jsonrpc: '2.0', id: 1, result: '0x2105' })
      },
    })

    await expect(relay('0x2105', { method: 'eth_chainId', params: [] })).resolves.toBe('0x2105')
    expect(calls).toEqual([['https://base-rpc.publicnode.com', {
      jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [],
    }]])
  })

  it('falls back on Wallet API outages, rejects unsafe API origins, and preserves RPC errors', async () => {
    const calls = []
    const relay = createDappRpcRelay({
      getToken: async () => 'extension-session-token',
      apiOrigin: 'https://wallet-api.example',
      fetchImpl: async (input) => {
        calls.push(String(input))
        return calls.length === 1
          ? new Response('unavailable', { status: 503 })
          : Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' })
      },
    })
    await expect(relay('0x1', { method: 'eth_chainId', params: [] })).resolves.toBe('0x1')
    expect(calls).toEqual(['https://wallet-api.example/v1/trade/evm-rpc', 'https://ethereum-rpc.publicnode.com'])
    expect(() => createDappRpcRelay({ getToken: async () => undefined, apiOrigin: 'https://user:pass@evil.example' })).toThrow()

    const providerError = createDappRpcRelay({
      getToken: async () => 'extension-session-token', apiOrigin: 'https://wallet-api.example',
      fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Rejected' } }),
    })
    await expect(providerError('0x1', { method: 'eth_call', params: [] })).rejects.toMatchObject({ code: -32000, message: 'Rejected' })
  })
})
