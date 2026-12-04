import { AbiCoder } from 'ethers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './assistantBilling'
import { CLASSIC_TOKEN_PROGRAM, SOL_MINT, USDC_MINT } from './jupiterOrder'
import { createContractPriceReader } from './contractPrices'
import { canOpenTokenSwap, decimalSupply, discoveryArtwork, readTokenIdentity } from './tokenDiscovery'

const secondMint = 'D6Qn4GGYgrZsJ9WBS4w1rNe7eHjg4pdfkWkkscvXpump'
const ethContract = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const blockHash = `0x${'ab'.repeat(32)}`
const signal = new AbortController().signal
const coder = AbiCoder.defaultAbiCoder()

beforeEach(() => vi.stubGlobal('window', { PDAO_CONFIG: {
  publicRpc: { ethereumRpc: 'https://example.test' },
  walletApi: { origin: BILLING_API_ORIGIN, jupiterTradeRpc: true, jupiterApi: true },
} }))
afterEach(() => vi.unstubAllGlobals())

function rpc(handle: (method: string, params: unknown[]) => unknown) {
  return vi.fn<typeof fetch>(async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body))
    return Response.json({ jsonrpc: '2.0', id, result: handle(method, params) })
  })
}

function mintData(extended = false) {
  return { context: { slot: 1234 }, value: { executable: false, lamports: 1, rentEpoch: 0,
    owner: extended ? 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' : CLASSIC_TOKEN_PROGRAM,
    data: { program: extended ? 'spl-token-2022' : 'spl-token', space: extended ? 256 : 82, parsed: {
      type: 'mint', info: { isInitialized: true, decimals: 6, supply: '18446744073709551615',
        extensions: extended ? [{ extension: 'tokenMetadata', state: { mint: secondMint, name: 'Second', symbol: 'USDC' } }] : [] },
    } } } }
}

describe('address-based Markets discovery', () => {
  it('reads authenticated Solana mint identity through the Wallet API and pins the Mainnet genesis', async () => {
    const upstream = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/solana-rpc`)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer wallet-jwt')
      const request = JSON.parse(String(init?.body))
      if (request.method === 'getGenesisHash') return Response.json({ jsonrpc: '2.0', id: request.id, result: genesis })
      expect(request.method).toBe('getAccountInfo')
      expect(request.params).toEqual([USDC_MINT, { encoding: 'jsonParsed' }])
      return Response.json({ jsonrpc: '2.0', id: request.id, result: mintData() })
    })
    vi.stubGlobal('fetch', upstream)
    const getToken = vi.fn(async (options: unknown) => {
      expect(options).toEqual({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
      return 'wallet-jwt'
    })
    const identity = await readTokenIdentity('solana', USDC_MINT, signal, fetch, getToken)
    expect(identity).toMatchObject({ address: USDC_MINT, kind: 'SPL Token', decimals: 6 })
    expect(upstream).toHaveBeenCalledTimes(2)
    expect(getToken).toHaveBeenCalledTimes(2)
  })

  it('keeps same-ticker mints distinct and checks identity before accepting public metadata', async () => {
    const read = rpc((method, params) => {
      if (method === 'getGenesisHash') return genesis
      expect(method).toBe('getAccountInfo')
      expect(params[1]).toEqual({ commitment: 'finalized', encoding: 'jsonParsed' })
      return mintData(params[0] === secondMint)
    })
    const first = await readTokenIdentity('solana', USDC_MINT, signal, read)
    const second = await readTokenIdentity('solana', `https://gmgn.ai/sol/token/Example_${secondMint}`, signal, read)
    expect(first.address).toBe(USDC_MINT)
    expect(second).toMatchObject({ address: secondMint, kind: 'Token-2022', symbol: 'USDC' })
    expect(decimalSupply(first.rawSupply, first.decimals!)).toBe('18446744073709.551615')
    expect(canOpenTokenSwap(first)).toBe(true)
    expect(canOpenTokenSwap(second)).toBe(false)
    expect(canOpenTokenSwap({ ...first, address: SOL_MINT })).toBe(false)
    const jupiterResponse = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const query = JSON.parse(String(init?.body)).query
      return Response.json({ provider: 'jupiter', capturedAt: new Date().toISOString(), tokens: query === first.address ? [{
        address: first.address, decimals: 6, name: 'USD Coin', symbol: 'USDC', priceUsd: 1,
      }] : [] })
    })
    vi.stubGlobal('fetch', jupiterResponse)
    const marketRead = createContractPriceReader({ config: { origin: BILLING_API_ORIGIN, jupiterApi: true } })
    const getToken = async () => 'wallet-jwt'
    const [listed, unlisted] = await marketRead([first, second], signal, getToken)
    expect(listed.metadata).toMatchObject({ name: 'USD Coin', symbol: 'USDC' })
    expect(discoveryArtwork(first, listed)).toEqual(listed.metadata)
    expect(discoveryArtwork(second, listed)).toBeUndefined()
    expect(discoveryArtwork({ ...first, decimals: undefined }, listed)).toBeUndefined()
    expect(discoveryArtwork({ ...first, decimals: 9 }, listed)).toBeUndefined()
    expect(discoveryArtwork(first, { ...listed, network: 'ethereum' })).toBeUndefined()
    expect(unlisted.address).toBe(second.address)
    expect(unlisted.metadata).toBeUndefined()
    expect(unlisted.status).toBe('unavailable')
    expect(read.mock.calls.every(([url]) => !String(url).includes('gmgn'))).toBe(true)
  })

  it('rejects address/network mismatches before making a request and stops at wrong-chain RPCs', async () => {
    const read = rpc(() => 'wrong network')
    await expect(readTokenIdentity('ethereum', secondMint, signal, read)).rejects.toThrow('Ethereum address')
    await expect(readTokenIdentity('solana', ethContract, signal, read)).rejects.toThrow('Solana mint')
    expect(read).not.toHaveBeenCalled()
    for (const [network, address] of [['solana', secondMint], ['ethereum', ethContract]] as const) {
      await expect(readTokenIdentity(network, address, signal, read)).rejects.toThrow(/Mainnet/)
    }
    expect(read.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).method)).toEqual(['getGenesisHash', 'getGenesisHash', 'eth_chainId', 'eth_chainId'])
  })

  it('rejects Solana token accounts, non-token programs, missing and uninitialized mints', async () => {
    const valid = mintData()
    for (const account of [null, { ...valid.value, owner: secondMint }, { ...valid.value, executable: true },
      { ...valid.value, data: { ...valid.value.data, parsed: { type: 'account', info: valid.value.data.parsed.info } } },
      { ...valid.value, data: { ...valid.value.data, parsed: { type: 'mint', info: { ...valid.value.data.parsed.info, isInitialized: false } } } }]) {
      const read = rpc(method => method === 'getGenesisHash' ? genesis : { ...valid, value: account })
      await expect(readTokenIdentity('solana', USDC_MINT, signal, read)).rejects.toThrow(/account|mint/)
    }
  })

  it('reads Ethereum contract quantities at one finalized hash and preserves missing optional fields', async () => {
    const supply = 2n ** 240n
    const read = rpc((method, params) => {
      if (method === 'eth_chainId') return '0x1'
      if (method === 'eth_getBlockByNumber') {
        expect(params).toEqual(['finalized', false])
        return { number: '0xabc', hash: blockHash }
      }
      expect(params[1]).toEqual({ blockHash, requireCanonical: true })
      if (method === 'eth_getCode') return '0x1234'
      expect(method).toBe('eth_call')
      const { to, data } = params[0] as { to: string; data: string }
      expect(to.toLowerCase()).toBe(ethContract)
      if (data === '0x18160ddd') return coder.encode(['uint256'], [supply])
      if (data.startsWith('0xdd62ed3e')) return coder.encode(['uint256'], [0n])
      if (data === '0x95d89b41') return coder.encode(['string'], ['USDC'])
      return '0x'
    })
    const token = await readTokenIdentity('ethereum', ethContract, signal, read)
    expect(token).toMatchObject({ height: '2748', rawSupply: supply.toString(), symbol: 'USDC', decimals: undefined, name: undefined })
    expect(canOpenTokenSwap(token)).toBe(false)
    const noToken = rpc(method => ({ eth_chainId: '0x1', eth_getBlockByNumber: { number: '0xabc', hash: blockHash }, eth_getCode: '0x00', eth_call: '0x' })[method])
    await expect(readTokenIdentity('ethereum', ethContract, signal, noToken)).rejects.toThrow('verify the token contract')
  })
})
