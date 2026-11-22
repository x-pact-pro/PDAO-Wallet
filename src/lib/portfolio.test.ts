import { afterEach, beforeAll, expect, it, vi } from 'vitest'

const owner = 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX'
const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const tokenAccount = 'So11111111111111111111111111111111111111112'
const legacyProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const token2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const ethOwner = '0x1234509876123450987612345098761234509876'
const usdc = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const otherToken = '0x0000000000000000000000000000000000000022'
let portfolio: typeof import('./portfolio')
beforeAll(async () => {
  vi.stubGlobal('window', { PDAO_CONFIG: { alchemy: { ethereumRpc: 'https://eth-mainnet.g.alchemy.com/fixture' } } })
  portfolio = await import('./portfolio')
}, 60_000)
const configure = async (reply: (method: string, params: unknown[]) => unknown) => {
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    const { method, params, id } = JSON.parse(String(options.body))
    const result = reply(method, params)
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }).replace('"large-sol-balance"', '9007199254740993'))
  })
  return portfolio
}
afterEach(() => vi.unstubAllGlobals())

it('preserves native dust and exact lamport quantities, and deduplicates EVM owners regardless of casing', async () => {
  const portfolio = await configure((method, params) => {
    if (method === 'eth_chainId' || method === 'eth_getBalance') return '0x1'
    if (method === 'getBalance') return { context: { slot: 1 }, value: params[0] === owner ? 1 : 'large-sol-balance' }
    throw new Error('Unexpected RPC')
  })
  const dust = await portfolio.readPortfolioBalances({ solana: [owner], ethereum: ['0xaB', '0xAb'] })
  expect(dust.map(balance => [balance.amount, balance.addresses])).toEqual([['0.000000001', 1], ['0.000000000000000001', 1]])
  const large = await portfolio.readPortfolioBalances({ solana: ['large'], ethereum: [] })
  expect(large[0].amount).toBe('9007199.254740993')
})

function splAccount(program: string, contract = mint, wallet = owner, raw = '25000001') {
  return { pubkey: tokenAccount, account: { owner: program, data: { parsed: { type: 'account', info: { owner: wallet, mint: contract, tokenAmount: { amount: raw, decimals: 6, uiAmountString: '25.000001' } } } } } }
}

it('keeps SPL partial results, rejects mismatched owners and avoids counting the same account twice', async () => {
  const portfolio = await configure((_method, params) => {
    if ((params[1] as { programId: string }).programId === token2022) throw new Error('Unavailable')
    return { value: [splAccount(legacyProgram), splAccount(legacyProgram), splAccount(legacyProgram, mint, tokenAccount)] }
  })
  const result = await portfolio.readSolanaTokenBalances([owner, owner])
  expect(result).toMatchObject({ addresses: 1, checked: 0, failed: 1, successfulReads: 1, tokens: [{ amount: '25.000001', owners: 1, accounts: 1 }] })
  expect(result.holdings).toMatchObject([{ owner, contract: mint, network: 'solana-mainnet', source: 'SPL Token' }])
})

function erc(contract: string, raw: string, symbol = 'USDC', decimals = '6') {
  return { token: { address_hash: contract, decimals, symbol, name: symbol, type: 'ERC-20' }, value: raw }
}

function reply(body: unknown) { return new Response(JSON.stringify(body)) }
function head(at = Date.now()) { return reply({ items: [{ height: 100, timestamp: new Date(at).toISOString() }] }) }

it('follows bounded index cursors, deduplicates contracts per owner and preserves full uint256 quantities', async () => {
  const indexed = vi.fn(async (input: string | URL) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/blocks')) return head()
    const first = !url.searchParams.has('id')
    const contract = url.pathname.includes(ethOwner) ? usdc : otherToken
    const row = erc(contract, String((1n << 256n) - 1n), 'TEST', contract === usdc ? '6' : '0')
    return reply({ items: [row], next_page_params: first ? { value: '20000000000000000000', id: 46, fiat_value: null } : null })
  })
  vi.stubGlobal('fetch', indexed)
  const result = await portfolio.readEthereumTokenBalances([ethOwner, ethOwner.toUpperCase(), otherToken])
  expect(result.failed).toBe(0)
  expect(result.holdings).toHaveLength(2)
  expect(result.holdings[0].amount).toBe('115792089237316195423570985008687907853269984665640564039457584007913129.639935')
  expect(result.holdings[1].amount).toBe(String((1n << 256n) - 1n))
  expect(indexed).toHaveBeenCalledTimes(5)
})

it.each(['stale', 'error', 'repeat', 'page limit', 'conflict', 'malformed'])('runs one verified Ethereum USDC fallback per owner on %s index results', async mode => {
  let pages = 0, calls = 0
  vi.stubGlobal('fetch', async (input: string | URL, options: RequestInit) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/blocks')) return head(mode === 'stale' ? Date.now() - 600000 : Date.now())
    if (url.hostname === 'eth.blockscout.com') {
      pages++
      if (mode === 'error') return new Response('', { status: 429 })
      const items = [erc(usdc, '9000000'), erc(otherToken, '2000001')]
      if (mode === 'conflict') items.push(erc(otherToken, '9'))
      if (mode === 'malformed') items.push(erc('invalid', '2'))
      return reply({ items, next_page_params: mode === 'repeat' ? { id: 1 } : mode === 'page limit' ? { id: pages } : null })
    }
    const call = JSON.parse(String(options.body))
    if (call.method === 'eth_chainId') return reply({ jsonrpc: '2.0', id: 1, result: '0x1' })
    expect(call.method).toBe('eth_call')
    expect(call.params).toEqual([{ to: usdc, data: `0x70a08231${ethOwner.slice(2).padStart(64, '0')}` }, 'latest'])
    calls++
    return reply({ jsonrpc: '2.0', id: 1, result: `0x${(25000001n).toString(16).padStart(64, '0')}` })
  })
  const result = await portfolio.readEthereumTokenBalances([ethOwner])
  expect(result).toMatchObject({ failed: 1, fallbackReads: 1 })
  expect(result.holdings.filter(t => t.contract === usdc)).toMatchObject([{ amount: '25.000001', source: 'Ethereum RPC', owner: ethOwner }])
  expect(calls).toBe(1)
  expect(pages).toBe(mode === 'stale' ? 0 : mode === 'page limit' ? 4 : mode === 'repeat' ? 2 : 1)
  if (mode === 'conflict') expect(result.holdings.some(t => t.contract === otherToken)).toBe(false)
})

it('binds metadata and fresh market prices by network, token address and decimals, never by ticker', async () => {
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL, options: RequestInit) => {
    const url = new URL(input); requests.push(url.href)
    if (url.pathname.endsWith('/blocks')) return head()
    if (url.hostname === 'eth.blockscout.com') return reply({ items: [erc(usdc, '25000001'), erc(otherToken, '1000000')], next_page_params: null })
    if (url.hostname === 'api.geckoterminal.com') {
      const isSolana = url.pathname.includes('/solana/')
      const address = isSolana ? tokenAccount : otherToken
      return reply({ data: [{ type: 'token', id: `${isSolana ? 'solana' : 'eth'}_${address}`, attributes: { address, decimals: isSolana ? 6 : 9, symbol: 'USDC', coingecko_coin_id: 'wrapped-test', name: 'Test coin', image_url: 'https://coin-images.coingecko.com/coins/images/fixture.png' } }] })
    }
    if (url.hostname === 'api.coingecko.com') {
      expect(url.searchParams.get('ids')).toBe('wrapped-test')
      return reply([{ id: 'wrapped-test', current_price: 2, last_updated: new Date().toISOString() }])
    }
    const call = JSON.parse(String(options.body))
    expect(call.method).toBe('getTokenAccountsByOwner')
    return reply({ jsonrpc: '2.0', id: 1, result: { value: call.params[1].programId === token2022 ? [splAccount(token2022, tokenAccount)] : [] } })
  })
  const price = { id: 'usd-coin', price: 0.97, observedAt: Date.now() }
  const result = await portfolio.readPortfolioTokens([owner], [ethOwner], [price])
  expect(result.notes).toEqual([])
  expect(result.tokens.find(t => t.contract === tokenAccount)).toMatchObject({ source: 'Token-2022', owner, marketId: 'wrapped-test', image: 'https://coin-images.coingecko.com/coins/images/fixture.png', scaledUnits: false })
  expect(result.tokens.find(t => t.contract === otherToken)?.marketId).toBeUndefined()
  expect(result.tokens.find(t => t.contract === usdc)?.marketId).toBe('usd-coin')
  expect(result.quotes).toMatchObject([{ id: 'wrapped-test', price: 2 }])
  expect(portfolio.portfolioAssetUsd('25.000001', price)).toBeCloseTo(24.25000097)
  expect(portfolio.portfolioAssetUsd('0', price)).toBe(0)
  expect(portfolio.portfolioAssetUsd(null, price)).toBeNull()
  expect(portfolio.portfolioAssetUsd('25', { ...price, observedAt: Date.now() - 600_000 })).toBeNull()
  expect(requests.filter(u => u.includes('api.coingecko.com'))).toHaveLength(1)
})

it.each([true, false])('distinguishes an on-chain USDC zero from an unreadable fallback (readable=%s)', async readable => {
  vi.stubGlobal('fetch', async (input: string | URL, options: RequestInit) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/blocks')) return head()
    if (url.hostname === 'eth.blockscout.com') {
      return new Response(JSON.stringify({ items: [erc(usdc, '9000000')], next_page_params: null }), { headers: { age: '600' } })
    }
    const call = JSON.parse(String(options.body))
    if (call.method === 'eth_chainId') return reply({ jsonrpc: '2.0', id: 1, result: '0x1' })
    return readable ? reply({ jsonrpc: '2.0', id: 1, result: `0x${'0'.repeat(64)}` }) : new Response('', { status: 503 })
  })
  const result = await portfolio.readPortfolioTokens([], [ethOwner])
  expect(result.tokens).toEqual([])
  expect(result.notes.join(' ')).toContain(readable ? 'checked on-chain for 1 of 1' : 'fallback was unavailable')
})

it('keeps exact Token-2022 base quantity when display units differ and ignores ambiguous metadata', async () => {
  vi.stubGlobal('fetch', async (input: string | URL, options: RequestInit) => {
    const url = new URL(input)
    if (url.hostname === 'api.geckoterminal.com') {
      const attrs = { address: tokenAccount, decimals: 6, coingecko_coin_id: 'some-coin' }
      const row = { type: 'token', id: `solana_${tokenAccount}`, attributes: attrs }
      return reply({ data: [row, { ...row, attributes: { ...attrs, coingecko_coin_id: 'other-coin' } }] })
    }
    const call = JSON.parse(String(options.body))
    const account = splAccount(token2022, tokenAccount)
    account.account.data.parsed.info.tokenAmount.uiAmountString = '50.000002'
    return reply({ jsonrpc: '2.0', id: 1, result: { value: call.params[1].programId === token2022 ? [account] : [] } })
  })
  const result = await portfolio.readPortfolioTokens([owner], [])
  expect(result.tokens).toMatchObject([{ raw: '25000001', amount: '25.000001', scaledUnits: true }])
  expect(result.tokens[0].marketId).toBeUndefined()
  expect(result.quotes).toEqual([])
  expect(portfolio.portfolioLogoUrl('https://coin-images.coingecko.com/coins/images/fixture.png')).toBeTruthy()
  expect(portfolio.portfolioLogoUrl('https://coin-images.coingecko.com.example.org/logo.png')).toBeUndefined()
})
