import { describe, expect, it } from 'vitest'
import {
  CHAIN_CONFIG, createScopedApprovalQueue, extensionRpcEndpoint, isPdaoHost, normalizeChainId,
  pageScope, parsePageRequest, scopeKey, validateNativeTransaction, validateRpcCall,
} from './dapp-protocol.mjs'

const extensionId = 'abcdefghijklmnopabcdefghijklmnop'
const scope = (tabId, documentId, origin = 'https://pump.fun') => ({ tabId, documentId, origin })
const sender = (overrides = {}) => ({
  id: extensionId, frameId: 0, documentId: 'document-a', tab: { id: 17 },
  url: 'https://pump.fun/swap?token=1', ...overrides,
})

describe('Chrome dApp provider boundary', () => {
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
})
