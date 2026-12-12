import { afterEach, describe, expect, it, vi } from 'vitest'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './assistantBilling'
import { createAlchemyFirstNativeRpc } from './nativeSend'

const receiver = `0x${'22'.repeat(20)}`
const chainId = '0x2105'

afterEach(() => vi.unstubAllGlobals())

describe('Alchemy-first native RPC routing', () => {
  it('uses the authenticated Alchemy route for Base and sends no key to the browser', async () => {
    vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: {
      origin: BILLING_API_ORIGIN, alchemyEvmTradeRpc: true, jupiterTradeRpc: true,
    }, publicRpc: {} } })
    const getToken = vi.fn(async (options: { authorizationParams: { audience: string } }) => {
      expect(options.authorizationParams.audience).toBe(BILLING_API_AUDIENCE)
      return 'signed-session-token'
    })
    const request = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/evm-rpc`)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer signed-session-token')
      expect(new Headers(init?.headers).get('x-pdao-chain-id')).toBe('8453')
      const rpc = JSON.parse(String(init?.body)) as { id: number; method: string }
      const result = rpc.method === 'eth_chainId' ? chainId : '0x5f5e100'
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result })
    })

    const rpc = createAlchemyFirstNativeRpc(getToken, request)
    const balance = await rpc.read('evm', 'eth_getBalance', [receiver, 'finalized'], value => value,
      false, false, 'base')

    expect(balance).toBe('0x5f5e100')
    expect(getToken).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('falls back to the public mainnet RPC when the protected Alchemy session is unavailable', async () => {
    vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: {
      origin: BILLING_API_ORIGIN, alchemyEvmTradeRpc: true, jupiterTradeRpc: true,
    }, publicRpc: {} } })
    const getToken = vi.fn(async () => undefined)
    const request = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('https://ethereum-rpc.publicnode.com')
      const rpc = JSON.parse(String(init?.body)) as { id: number; method: string }
      const result = rpc.method === 'eth_chainId' ? '0x1' : '0x123'
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result })
    })

    const rpc = createAlchemyFirstNativeRpc(getToken, request)
    const balance = await rpc.read('evm', 'eth_getBalance', [receiver, 'finalized'], value => value)

    expect(balance).toBe('0x123')
    expect(getToken).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('keeps the optional extension API host permission gate and falls back safely', async () => {
    vi.stubGlobal('location', { protocol: 'chrome-extension:' })
    vi.stubGlobal('chrome', { permissions: { contains: vi.fn(async () => false) } })
    vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: {
      origin: BILLING_API_ORIGIN, alchemyEvmTradeRpc: true, jupiterTradeRpc: true,
    }, publicRpc: {} } })
    const getToken = vi.fn(async () => 'signed-session-token')
    const request = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe('https://ethereum-rpc.publicnode.com')
      const rpc = JSON.parse(String(init?.body)) as { id: number; method: string }
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: rpc.method === 'eth_chainId' ? '0x1' : '0x1' })
    })
    const rpc = createAlchemyFirstNativeRpc(getToken, request)
    await expect(rpc.read('evm', 'eth_getBalance', [receiver, 'finalized'], value => value))
      .resolves.toBe('0x1')
    expect(getToken).not.toHaveBeenCalled()
    expect(chrome.permissions.contains).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledTimes(2)
  })
})
