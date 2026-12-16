import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import bs58 from 'bs58'

const owner = 'DR3kbfVQFKU4MrsNoUd5EfTz8T7aUeXU1yFXeTUyVFqX'
const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const tokenAccount = 'So11111111111111111111111111111111111111112'
const legacyProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const token2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const solanaMainnet = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const ethOwner = '0x1234509876123450987612345098761234509876'
const usdc = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const otherToken = '0x0000000000000000000000000000000000000022'
const streamflowProgram = 'strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m'
const walletMarketApi = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com'
let portfolio: typeof import('./portfolio')
beforeAll(async () => {
  vi.stubGlobal('window', { PDAO_CONFIG: { publicRpc: { ethereumRpc: 'https://eth-mainnet.g.alchemy.com/fixture' } } })
  portfolio = await import('./portfolio')
}, 60_000)
const configure = async (reply: (method: string, params: unknown[]) => unknown) => {
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    const { method, params, id } = JSON.parse(String(options.body))
    const result = method === 'getGenesisHash' ? solanaMainnet : reply(method, params)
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
  expect(dust.find(balance => balance.network === 'solana-mainnet')).toMatchObject({
    amount: '0.000000001', addresses: 1,
  })
  expect(dust.find(balance => balance.network === 'ethereum-mainnet')).toMatchObject({
    amount: '0.000000000000000001', addresses: 1,
  })
  expect(dust.filter(balance => balance.network !== 'solana-mainnet' && balance.network !== 'ethereum-mainnet')
    .every(balance => balance.amount === null && balance.checked === 0)).toBe(true)
  const large = await portfolio.readPortfolioBalances({ solana: ['large'], ethereum: [] })
  expect(large[0].amount).toBe('9007199.254740993')
})

function splAccount(program: string, contract = mint, wallet = owner, raw = '25000001') {
  return { pubkey: tokenAccount, account: { owner: program, data: { parsed: { type: 'account', info: { owner: wallet, mint: contract, tokenAmount: { amount: raw, decimals: 6, uiAmountString: '25.000001' } } } } } }
}

function rawAccount(program: string, pubkey: string, contract: string, raw: bigint, wallet = owner) {
  const bytes = new Uint8Array(72)
  bytes.set(bs58.decode(contract)); bytes.set(bs58.decode(wallet), 32)
  new DataView(bytes.buffer).setBigUint64(64, raw, true)
  return { pubkey, account: { owner: program, data: [btoa(String.fromCharCode(...bytes)), 'base64'] } }
}

it('keeps SPL partial results, rejects mismatched owners and avoids counting the same account twice', async () => {
  const requests: { program: string; encoding: string }[] = []
  const portfolio = await configure((_method, params) => {
    requests.push({ program: (params[1] as { programId: string }).programId, encoding: (params[2] as { encoding: string }).encoding })
    if ((params[1] as { programId: string }).programId === token2022) throw new Error('Unavailable')
    return { value: [splAccount(legacyProgram), splAccount(legacyProgram), splAccount(legacyProgram, mint, tokenAccount)] }
  })
  const result = await portfolio.readSolanaTokenBalances([owner, owner])
  expect(result).toMatchObject({ addresses: 1, checked: 0, failed: 1, successfulReads: 2, tokens: [{ amount: '25.000001', owners: 1, accounts: 1 }] })
  expect(result.holdings).toMatchObject([{ owner, contract: mint, network: 'solana-mainnet', source: 'SPL Token' }])
  expect(requests.filter(request => request.program === legacyProgram && request.encoding === 'base64')).toHaveLength(1)
})

it('retries an incomplete parsed SPL inventory with a coherent binary snapshot', async () => {
  const secondTokenAccount = bs58.encode(Uint8Array.from({ length: 32 }, (_, index) => index + 1))
  const requests: string[] = []
  const portfolio = await configure((method, params) => {
    if (method !== 'getTokenAccountsByOwner') throw new Error('Unexpected RPC')
    const program = (params[1] as { programId: string }).programId
    const encoding = (params[2] as { encoding: string }).encoding
    requests.push(`${program}:${encoding}`)
    if (program === token2022) return { value: [] }
    if (encoding === 'jsonParsed') return { value: [splAccount(legacyProgram), { pubkey: secondTokenAccount, account: { owner: legacyProgram, data: {} } }] }
    return { value: [
      rawAccount(legacyProgram, tokenAccount, mint, 25000001n),
      rawAccount(legacyProgram, secondTokenAccount, mint, 12000000n),
    ] }
  })
  const result = await portfolio.readSolanaTokenBalances([owner])
  expect(result).toMatchObject({
    addresses: 1, checked: 1, failed: 0, tokens: [{ mint, amount: '37.000001', accounts: 2, owners: 1 }],
  })
  expect(requests).toContain(`${legacyProgram}:base64`)
})

function erc(contract: string, raw: string, symbol = 'USDC', decimals: string | null = '6') {
  return { token: { address_hash: contract, decimals, symbol, name: symbol, type: 'ERC-20' }, value: raw }
}

function reply(body: unknown) { return new Response(JSON.stringify(body)) }
function marketReply(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
}
function streamflowReply(rows: unknown[] = []) {
  return new Response(JSON.stringify(rows), { headers: { 'content-type': 'application/json', date: new Date().toUTCString() } })
}
function head(at = Date.now()) { return reply({ items: [{ height: 100, timestamp: new Date(at).toISOString() }] }) }

it('follows bounded index cursors, deduplicates contracts per owner and preserves full uint256 quantities', async () => {
  const indexed = vi.fn(async (input: string | URL) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/blocks')) return head()
    const first = !url.searchParams.has('id')
    const contract = url.pathname.includes(ethOwner) ? usdc : otherToken
    const row = erc(contract, String((1n << 256n) - 1n), 'TEST', contract === usdc ? '6' : '0')
    return reply({ items: [first && contract === otherToken ? { ...row, token: { ...row.token, decimals: null } } : row],
      next_page_params: first ? { value: '20000000000000000000', id: 46, fiat_value: null } : null })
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

it('keeps token inventory independent of DEX and oracle metadata or price services', async () => {
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL, options: RequestInit) => {
    const url = new URL(input); requests.push(url.href)
    if (url.pathname.endsWith('/blocks')) return head()
    if (url.hostname === 'api-public.streamflow.finance') return streamflowReply()
    if (url.hostname === 'eth.blockscout.com') return reply({ items: [erc(usdc, '25000001'), erc(otherToken, '1000000')], next_page_params: null })
    if (url.hostname === 'api.geckoterminal.com') {
      const isSolana = url.pathname.includes('/solana/')
      const address = isSolana ? tokenAccount : otherToken
      return reply({ data: [{ type: 'token', id: `${isSolana ? 'solana' : 'eth'}_${address}`, attributes: { address, decimals: isSolana ? 6 : 9, symbol: 'USDC', coingecko_coin_id: 'wrapped-test', name: 'Test coin', image_url: 'https://coin-images.coingecko.com/coins/images/fixture.png' } }] })
    }
    if (url.hostname === 'api.dexscreener.com') {
      if (!url.pathname.includes('/solana/')) return reply([])
      return reply([{ chainId: 'solana', baseToken: { address: tokenAccount }, quoteToken: { address: mint }, pairAddress: owner,
        dexId: 'orca', priceUsd: '2', liquidity: { usd: 90000 }, txns: { m5: { buys: 1, sells: 2 } },
        info: { imageUrl: `https://cdn.dexscreener.com/cms/images/${'f4'.repeat(32)}` } }])
    }
    const call = JSON.parse(String(options.body))
    if (call.method === 'getGenesisHash') return reply({ jsonrpc: '2.0', id: 1, result: solanaMainnet })
    expect(call.method).toBe('getTokenAccountsByOwner')
    const row = call.params[2].encoding === 'base64' ? rawAccount(token2022, tokenAccount, tokenAccount, 25000001n) : splAccount(token2022, tokenAccount)
    return reply({ jsonrpc: '2.0', id: 1, result: { value: call.params[1].programId === token2022 ? [row] : [] } })
  })
  const price = { id: 'usd-coin', price: 0.97, observedAt: Date.now() }
  const result = await portfolio.readPortfolioTokens([owner], [ethOwner])
  expect(result.complete).toBe(true)
  expect(result.notes).toEqual([])
  const held = result.tokens.find(t => t.contract === tokenAccount)!
  expect(held).toMatchObject({ source: 'Token-2022', owner, scaledUnits: false, amount: '25.000001' })
  expect(held.name).toBeUndefined()
  expect(held.symbol).toBeUndefined()
  expect(held.image).toBeUndefined()
  expect(held.fallbackImage).toBeUndefined()
  expect(portfolio.valuePortfolioToken(held).usd).toBeNull()
  expect(portfolio.valuePortfolioToken({ ...held, network: 'ethereum-mainnet' }).usd).toBeNull()
  expect(portfolio.valuePortfolioToken({ ...held, contract: mint }).usd).toBeNull()
  expect(portfolio.valuePortfolioToken({ ...held, decimals: 9 }).usd).toBeNull()
  expect(portfolio.valuePortfolioToken({ ...held, scaledUnits: true }).usd).toBeNull()
  expect(portfolio.valuePortfolioToken({ ...held, amount: null, decimals: null }).usd).toBeNull()
  expect(portfolio.valuePortfolioToken(held, Date.now() + 301000).usd).toBeNull()
  expect(result.tokens.find(t => t.contract === otherToken)?.amount).toBe('1')
  expect(result.tokens.find(t => t.contract === otherToken)?.image).toBeUndefined()
  expect(result.tokens.find(t => t.contract === usdc)).toMatchObject({ name: 'USDC', amount: '25.000001' })
  expect(portfolio.portfolioAssetUsd('25.000001', price)).toBeCloseTo(24.25000097)
  expect(portfolio.portfolioAssetUsd('0', price)).toBe(0)
  expect(portfolio.portfolioAssetUsd(null, price)).toBeNull()
  expect(portfolio.portfolioAssetUsd('25', { ...price, observedAt: Date.now() - 600_000 })).toBeNull()
  expect(requests.filter(u => /coingecko|geckoterminal|dexscreener|opensea/.test(u))).toHaveLength(0)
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
  expect(result.notes.join(' ')).toContain(readable ? 'checked directly for 1 of 1 wallet addresses' : 'USDC balance could not be checked')
})

it('keeps exact Token-2022 base quantity when display units differ and ignores ambiguous metadata', async () => {
  vi.stubGlobal('fetch', async (input: string | URL, options: RequestInit) => {
    const url = new URL(input)
    if (url.hostname === 'api-public.streamflow.finance') return streamflowReply()
    if (url.hostname === 'api.dexscreener.com') return reply([])
    if (url.hostname === 'api.geckoterminal.com') {
      const attrs = { address: mint, decimals: 6, coingecko_coin_id: 'some-coin' }
      const row = { type: 'token', id: `solana_${mint}`, attributes: attrs }
      return reply({ data: [row, { ...row, attributes: { ...attrs, coingecko_coin_id: 'other-coin' } }] })
    }
    const call = JSON.parse(String(options.body))
    if (call.method === 'getGenesisHash') return reply({ jsonrpc: '2.0', id: 1, result: solanaMainnet })
    if (call.params[2].encoding === 'base64') return reply({ jsonrpc: '2.0', id: 1, result: { value: call.params[1].programId === token2022 ? [rawAccount(token2022, tokenAccount, mint, 25000001n)] : [] } })
    const account = splAccount(token2022, mint)
    account.account.data.parsed.info.tokenAmount.uiAmountString = '50.000002'
    return reply({ jsonrpc: '2.0', id: 1, result: { value: call.params[1].programId === token2022 ? [account] : [] } })
  })
  const result = await portfolio.readPortfolioTokens([owner], [])
  expect(result.tokens).toMatchObject([{ raw: '25000001', amount: '25.000001', scaledUnits: true }])
  expect(result.tokens[0]).not.toHaveProperty('contractPrice')
  expect(portfolio.valuePortfolioToken(result.tokens[0]).usd).toBeNull()
  expect(portfolio.portfolioLogoUrl('https://coin-images.coingecko.com/coins/images/fixture.png')).toBeTruthy()
  expect(portfolio.portfolioLogoUrl('https://coin-images.coingecko.com.example.org/logo.png')).toBeUndefined()
})

it('continues beyond 200 ERC-20 contracts, retries a failed cursor, and keeps earlier observations and raw units', async () => {
  let now = Date.now(), failPage = 4, fallbacks = 0
  const time = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const pages: number[] = []
  const contract = (i: number) => `0x${(i + 1000).toString(16).padStart(40, '0')}`
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/blocks')) return head(now)
    if (url.hostname === 'eth.blockscout.com') {
      expect(url.pathname).toBe(`/api/v2/addresses/${ethOwner}/tokens`)
      expect(url.searchParams.get('type')).toBe('ERC-20')
      const page = Number(url.searchParams.get('id') ?? 0)
      pages.push(page)
      if (page === failPage) { failPage = -1; return new Response('', { status: 503 }) }
      const items = Array.from({ length: page === 5 ? 2 : 50 }, (_, i) => erc(contract(page * 50 + i), '123', 'TEST'))
      if (page === 5) {
        items[0] = erc(contract(250), '123', 'TEST', null)
        items[1] = erc(contract(0), '124', 'TEST') // Divergent overlap across batches.
      }
      return reply({ items, next_page_params: page === 5 ? null : { id: page + 1, value: '123', fiat_value: '2.5e-10' } })
    }
    if (url.hostname === 'api.dexscreener.com') return reply([])
    if (url.hostname === 'api.geckoterminal.com') {
      expect(url.pathname.split('/').at(-1)!.split(',').length).toBeLessThanOrEqual(30)
      return reply({ data: [] })
    }
    const call = JSON.parse(String(init.body))
    expect(['eth_chainId', 'eth_call']).toContain(call.method)
    if (call.method === 'eth_call') fallbacks++
    return reply({ id: 1, jsonrpc: '2.0', result: call.method === 'eth_call' ? `0x${'0'.repeat(64)}` : '0x1' })
  })
  try {
    let snapshot = await portfolio.readPortfolioTokens([], [ethOwner])
    const firstAt = now
    expect(snapshot.tokens).toHaveLength(200)
    expect(pages).toEqual([0, 1, 2, 3])
    expect(snapshot.loadMoreLabel).toBe('Load more Ethereum tokens')
    const [one, two] = await Promise.all([snapshot.loadMore!(), snapshot.loadMore!()])
    expect(one).toBe(two)
    expect(pages).toEqual([0, 1, 2, 3, 4])
    expect(one.tokens).toHaveLength(200)
    now += 301_000
    snapshot = await one.loadMore!()
    expect(pages).toEqual([0, 1, 2, 3, 4, 4, 5])
    expect(snapshot.tokens).toHaveLength(250)
    expect(snapshot.tokens.some(t => t.contract === contract(0))).toBe(false)
    expect(snapshot.tokens.find(t => t.contract === contract(1))?.observedAt).toBe(firstAt)
    expect(portfolio.freshPortfolioObservation(firstAt)).toBe(false)
    const unknown = snapshot.tokens.find(t => t.contract === contract(250))
    expect(unknown).toMatchObject({ raw: '123', amount: null, decimals: null, observedAt: now })
    expect(portfolio.portfolioAssetUsd(unknown!.amount, { id: 'test', price: 5, observedAt: now })).toBeNull()
    expect(snapshot.notes.join(' ')).toContain('could not be loaded')
    expect(snapshot.loadMore).toBeUndefined()
    expect(fallbacks).toBe(1)
  } finally { time.mockRestore() }
})

it('detects a cross-batch cursor cycle, and completes on a terminal page independently per owner', async () => {
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/blocks')) return head()
    if (url.hostname === 'eth.blockscout.com') {
      const isFirst = url.pathname.includes(ethOwner)
      const page = Number(url.searchParams.get('id') ?? 0)
      requests.push(`${isFirst}:${page}`)
      return reply({ items: [erc(otherToken, '12')], next_page_params: page < 4 ? { id: page + 1 } : isFirst ? { id: 2 } : null })
    }
    const call = JSON.parse(String(init.body))
    return reply({ id: 1, jsonrpc: '2.0', result: call.method === 'eth_call' ? `0x${'0'.repeat(64)}` : '0x1' })
  })
  const batch = await portfolio.readEthereumTokenBalances([ethOwner, otherToken])
  expect(batch.failed).toBe(2)
  const final = await batch.loadMore!()
  expect(final).toMatchObject({ failed: 1, fallbackReads: 1 })
  expect(final.loadMore).toBeUndefined()
  expect(final.holdings.map(t => t.owner)).toEqual([ethOwner, otherToken])
  expect(requests).toHaveLength(10)
})

it('reads both SPL programs without fetching unrelated DEX metadata pages', async () => {
  const key = (i: number) => {
    const bytes = new Uint8Array(32)
    new DataView(bytes.buffer).setUint32(28, i)
    return bs58.encode(bytes)
  }
  let requests = 0
  const metadataBatchSizes: number[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    const url = new URL(input)
    if (url.hostname === 'api-public.streamflow.finance') return streamflowReply()
    if (url.hostname === 'api.dexscreener.com') return reply([])
    if (url.hostname === 'api.geckoterminal.com') {
      metadataBatchSizes.push(url.pathname.split('/').at(-1)!.split(',').length)
      return reply({ data: [] })
    }
    const call = JSON.parse(String(init.body))
    if (call.method === 'getGenesisHash') return reply({ jsonrpc: '2.0', id: 1, result: solanaMainnet })
    expect(call.method).toBe('getTokenAccountsByOwner')
    const [wallet, { programId }] = call.params
    expect(wallet).toBe(owner)
    requests++
    const offset = programId === token2022 ? 110 : 0
    const rows = Array.from({ length: 110 }, (_, i) => {
      const n = i + offset
      return { ...splAccount(programId, key(1000 + n)), pubkey: key(500 + n) }
    })
    return reply({ id: 1, jsonrpc: '2.0', result: { value: rows } })
  })
  let result = await portfolio.readPortfolioTokens([owner], [])
  expect(result.notes).toEqual([])
  expect(result.tokens).toHaveLength(220)
  expect(result.loadMore).toBeUndefined()
  expect(metadataBatchSizes).toEqual([])
  expect(requests).toBe(2)
})

it('never reads native or SPL holdings from a wrong-genesis Solana endpoint', async () => {
  const requests = vi.fn(async (input: string | URL, init: RequestInit) => {
    if (new URL(input).hostname === 'api-public.streamflow.finance') return streamflowReply()
    expect(JSON.parse(String(init.body)).method).toBe('getGenesisHash')
    return reply({ jsonrpc: '2.0', id: 1, result: 'wrong-fixture-network' })
  })
  vi.stubGlobal('fetch', requests)
  const [native, tokens] = await Promise.all([
    portfolio.readPortfolioBalances({ solana: [owner], ethereum: [] }),
    portfolio.readPortfolioTokens([owner], []),
  ])
  expect(native[0]).toMatchObject({ amount: null, checked: 0 })
  expect(tokens.tokens).toEqual([])
  expect(tokens.complete).toBe(false)
  expect(tokens.notes.join(' ')).toContain('could not be loaded')
  expect(requests).toHaveBeenCalled()
})

it('shows only the unclaimed remainder of active Streamflow recipient streams', async () => {
  const streamKey = (i: number) => {
    const bytes = new Uint8Array(32)
    new DataView(bytes.buffer).setUint32(28, i)
    return bs58.encode(bytes)
  }
  const active = { chain: 'SOLANA', programId: streamflowProgram, recipient: owner, address: streamKey(700), mint,
    amount: '1000000', claimedAmount: '300000', isClosed: false, isFucked: false, canceledDt: null }
  const closed = { ...active, address: streamKey(701), amount: '5000000', claimedAmount: '0', isClosed: true }
  const cancelled = { ...active, address: streamKey(702), amount: '7000000', claimedAmount: '0', canceledDt: '2026-11-25T00:00:00Z' }
  const mintData = new Uint8Array(82)
  mintData[44] = 6; mintData[45] = 1
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    const url = new URL(input)
    if (url.hostname === 'api-public.streamflow.finance') {
      expect(url.searchParams.get('recipient')).toBe(owner)
      return streamflowReply([active, closed, cancelled])
    }
    if (url.hostname === 'api.dexscreener.com' || url.hostname === 'api.geckoterminal.com') return reply([])
    const call = JSON.parse(String(init.body))
    if (call.method === 'getGenesisHash') return reply({ jsonrpc: '2.0', id: 1, result: solanaMainnet })
    if (call.method === 'getMultipleAccounts') {
      expect(call.params).toEqual([[mint], { commitment: 'confirmed', encoding: 'base64', dataSlice: { offset: 0, length: 82 } }])
      return reply({ jsonrpc: '2.0', id: 1, result: { value: [{ owner: legacyProgram, data: [btoa(String.fromCharCode(...mintData)), 'base64'] }] } })
    }
    expect(call.method).toBe('getTokenAccountsByOwner')
    return reply({ jsonrpc: '2.0', id: 1, result: { value: [] } })
  })
  const result = await portfolio.readPortfolioTokens([owner], [])
  expect(result.notes).toEqual([])
  expect(result.tokens).toMatchObject([{
    source: 'Streamflow', streamflow: true, streamIds: [active.address], raw: '700000', amount: '0.7',
    decimals: 6, contract: mint, owner,
  }])
})

it('uses the authenticated Wallet Market API for Alchemy Solana tokens and paginates without losing metadata', async () => {
  vi.stubGlobal('window', {
    PDAO_CONFIG: {
      publicRpc: { ethereumRpc: 'https://eth-mainnet.g.alchemy.com/fixture' },
      walletApi: { origin: walletMarketApi },
    },
  })
  const requests: { page: number; authorization: string }[] = []
  const getToken = vi.fn(async () => 'fixture-user-access-token')
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    if (url.origin === walletMarketApi) {
      const body = JSON.parse(String(init?.body))
      requests.push({ page: Number(body.page ?? 1), authorization: new Headers(init?.headers).get('authorization') ?? '' })
      expect(body).toMatchObject({ network: 'solana', address: owner })
      const page = Number(body.page ?? 1)
      return marketReply({
        network: 'solana-mainnet', address: owner, provider: 'alchemy-das', page, total: 2,
        ...(page === 1 ? { nextPage: 2 } : {}),
        assets: [{
          mint: page === 1 ? mint : tokenAccount,
          owner,
          balanceRaw: page === 1 ? '9007199254740993' : '25000001',
          decimals: 6,
          source: page === 1 ? 'SPL Token' : 'Token-2022',
          name: page === 1 ? 'Verified Alchemy Name' : 'Second Token',
          symbol: page === 1 ? 'HLS' : 'TWO',
          imageUrl: 'https://assets.coingecko.com/coins/images/1/large.png',
        }],
        capturedAt: new Date().toISOString(),
        partial: false,
      })
    }
    if (url.hostname === 'api-public.streamflow.finance') return streamflowReply()
    if (url.hostname === 'api.dexscreener.com' || url.hostname === 'api.geckoterminal.com') return reply([])
    throw Error(`Unexpected portfolio request: ${url.href}`)
  })

  let snapshot = await portfolio.readPortfolioTokens([owner], [], undefined, getToken)
  expect(snapshot).toMatchObject({
    complete: false,
    loadMoreLabel: 'Load more Solana tokens',
    tokens: [{
      network: 'solana-mainnet', owner, contract: mint, raw: '9007199254740993',
      amount: '9007199254.740993', source: 'Alchemy DAS', name: 'Verified Alchemy Name', symbol: 'HLS',
    }],
  })
  expect(getToken).toHaveBeenCalledWith({ authorizationParams: { audience: 'https://wallet.privatedao.org/api' } })
  expect(requests).toEqual([{ page: 1, authorization: 'Bearer fixture-user-access-token' }])
  snapshot = await snapshot.loadMore!()
  expect(snapshot.complete).toBe(true)
  expect(snapshot.tokens).toHaveLength(2)
  expect(snapshot.tokens.find(token => token.contract === tokenAccount)).toMatchObject({
    raw: '25000001', amount: '25.000001', source: 'Alchemy DAS', name: 'Second Token', symbol: 'TWO',
  })
  expect(snapshot.loadMore).toBeUndefined()
  expect(requests.map(request => request.page)).toEqual([1, 2])
  expect(requests.every(request => request.authorization === 'Bearer fixture-user-access-token')).toBe(true)
})

it('values Solana holdings with fresh authenticated Jupiter prices and backfills missing token metadata', async () => {
  vi.stubGlobal('window', {
    PDAO_CONFIG: {
      publicRpc: { ethereumRpc: 'https://eth-mainnet.g.alchemy.com/fixture' },
      walletApi: { origin: walletMarketApi, jupiterApi: true },
    },
  })
  const getToken = vi.fn(async () => 'fixture-user-access-token')
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    if (url.origin === walletMarketApi) {
      const body = JSON.parse(String(init?.body))
      requests.push(body.action ?? body.network)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-user-access-token')
      if (body.action === 'token-search') {
        expect(body.query).toBe(mint)
        return marketReply({
          provider: 'jupiter', capturedAt: new Date().toISOString(),
          tokens: [{
            address: mint, name: 'USD Coin', symbol: 'USDC', decimals: 6,
            image: 'https://static.jup.ag/token.png', priceUsd: 1,
          }],
        })
      }
      expect(body).toMatchObject({ network: 'solana', address: owner, page: 1 })
      return marketReply({
        network: 'solana-mainnet', address: owner, provider: 'alchemy-das', page: 1, total: 1,
        assets: [{ mint, owner, balanceRaw: '25000001', decimals: 6, source: 'SPL Token' }],
        capturedAt: new Date().toISOString(), partial: false,
      })
    }
    if (url.hostname === 'api-public.streamflow.finance') return streamflowReply()
    throw Error(`Unexpected portfolio request: ${url.href}`)
  })

  const result = await portfolio.readPortfolioTokens([owner], [], undefined, getToken)
  const holding = result.tokens[0]
  expect(holding).toMatchObject({
    contract: mint, amount: '25.000001', name: 'USD Coin', symbol: 'USDC',
    image: 'https://static.jup.ag/token.png',
    marketPrice: { network: 'solana-mainnet', address: mint, priceUsd: 1, provider: 'Jupiter' },
  })
  expect(portfolio.valuePortfolioToken(holding).usd).toBeCloseTo(25.000001)
  expect(requests).toEqual(['solana', 'token-search'])
})

it('does not send Solana token inventory to public RPCs when the Wallet API rejects authorization', async () => {
  vi.stubGlobal('window', {
    PDAO_CONFIG: {
      publicRpc: { ethereumRpc: 'https://eth-mainnet.g.alchemy.com/fixture' },
      walletApi: { origin: walletMarketApi },
    },
  })
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(input)
    requests.push(url.origin)
    if (url.origin === walletMarketApi) return new Response('', { status: 401 })
    if (url.hostname === 'api-public.streamflow.finance') return streamflowReply()
    throw Error(`Unexpected portfolio request: ${url.origin}`)
  })
  const getToken = vi.fn(async () => 'fixture-user-access-token')
  const snapshot = await portfolio.readPortfolioTokens([owner], [], undefined, getToken)
  expect(snapshot.tokens).toEqual([])
  expect(snapshot.notes).toContain('Sign in to load all Solana token balances and details.')
  expect(requests).not.toContain('https://api.mainnet-beta.solana.com')
  expect(requests).not.toContain('https://solana-rpc.publicnode.com')
})

it('does not make an unauthenticated Solana token inventory request', async () => {
  vi.stubGlobal('window', {
    PDAO_CONFIG: {
      publicRpc: { ethereumRpc: 'https://eth-mainnet.g.alchemy.com/fixture' },
      walletApi: { origin: walletMarketApi },
    },
  })
  const fetchRequest = vi.fn()
  vi.stubGlobal('fetch', fetchRequest)
  const result = await portfolio.readSolanaTokenBalances([owner], async () => undefined)
  expect(result).toMatchObject({
    addresses: 1, checked: 0, failed: 1, authorizationRequired: true, holdings: [], tokens: [],
  })
  expect(fetchRequest).not.toHaveBeenCalled()
})

it('reads authenticated Solana native balance through the Wallet Market API and validates exact lamports', async () => {
  vi.stubGlobal('window', {
    PDAO_CONFIG: {
      publicRpc: { ethereumRpc: 'https://eth-mainnet.g.alchemy.com/fixture' },
      walletApi: { origin: walletMarketApi },
    },
  })
  const getToken = vi.fn(async () => 'fixture-user-access-token')
  const calls: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    expect(url.origin).toBe(walletMarketApi)
    const body = JSON.parse(String(init?.body))
    calls.push(body)
    return marketReply({
      network: 'solana-mainnet', address: owner, provider: 'alchemy',
      native: { symbol: 'SOL', balanceRaw: '9007199254740993', balance: '9007199.254740993' },
      capturedAt: new Date().toISOString(),
    })
  })
  const [balance] = await portfolio.readPortfolioBalances({ solana: [owner], ethereum: [] }, getToken)
  expect(calls).toEqual([{ network: 'solana-native', address: owner }])
  expect(balance).toMatchObject({ network: 'solana-mainnet', symbol: 'SOL', amount: '9007199.254740993', checked: 1 })
  expect(getToken).toHaveBeenCalledWith({ authorizationParams: { audience: 'https://wallet.privatedao.org/api' } })
})

it('uses Arc USDC ERC-20 units for the portfolio and never counts the 18-decimal gas view', async () => {
  vi.stubGlobal('window', {
    PDAO_CONFIG: {
      publicRpc: { ethereumRpc: 'https://eth-mainnet.g.alchemy.com/fixture' },
      walletApi: { origin: walletMarketApi },
    },
  })
  const getToken = vi.fn(async () => 'fixture-user-access-token')
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    expect(url.origin).toBe(walletMarketApi)
    const { chainId, address } = JSON.parse(String(init?.body))
    if (chainId === 5042) return marketReply({
      chainId, address, provider: 'alchemy', blockNumber: '0x123',
      native: { symbol: 'USDC', balanceRaw: '1000000000000000000', balance: '1' },
      arcUsdc: { address: '0x3600000000000000000000000000000000000000', symbol: 'USDC',
        decimals: 6, balanceRaw: '25000001', balance: '25.000001' },
      tokens: [], capturedAt: new Date().toISOString(),
    })
    const symbol = 'ETH'
    return marketReply({
      chainId, address, provider: 'alchemy', blockNumber: '0x123',
      native: { symbol, balanceRaw: '0', balance: '0' }, tokens: [], capturedAt: new Date().toISOString(),
    })
  })
  const balances = await portfolio.readPortfolioBalances({ solana: [], ethereum: [ethOwner] }, getToken)
  expect(balances.find(balance => balance.network === 'arc-mainnet')).toMatchObject({
    symbol: 'USDC', amount: '25.000001', addresses: 1, checked: 1,
  })
})

it('loads and values EVM token metadata and LI.FI prices on every configured mainnet', async () => {
  vi.stubGlobal('window', {
    PDAO_CONFIG: {
      publicRpc: { ethereumRpc: 'https://eth-mainnet.g.alchemy.com/fixture' },
      walletApi: { origin: walletMarketApi },
    },
  })
  const chains = [
    ['ethereum-mainnet', 1], ['base-mainnet', 8453], ['arbitrum-mainnet', 42161],
    ['robinhood-mainnet', 4663], ['arc-mainnet', 5042],
  ] as const
  const contracts = new Map(chains.map(([, chainId]) => [chainId, `0x${chainId.toString(16).padStart(40, '0')}`]))
  const getToken = vi.fn(async () => 'fixture-user-access-token')
  const calls: { path: string; chainId: number; authorization: string }[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    if (url.origin === walletMarketApi) {
      const body = JSON.parse(String(init?.body))
      const authorization = new Headers(init?.headers).get('authorization') ?? ''
      calls.push({ path: url.pathname, chainId: body.chainId, authorization })
      if (url.pathname.endsWith('/market/assets')) {
        const address = contracts.get(body.chainId)!
        const tokens = [{ address, balanceRaw: '2000000', metadata: {
          chainId: body.chainId, address, decimals: 6, name: `Token ${body.chainId}`, symbol: `T${body.chainId}`,
        } }]
        return marketReply({
          chainId: body.chainId, address: ethOwner, provider: 'alchemy', blockNumber: '0x123',
          native: { symbol: body.chainId === 5042 ? 'USDC' : 'ETH', balanceRaw: '0', balance: '0' },
          tokens, capturedAt: new Date().toISOString(),
        })
      }
      expect(url.pathname).toBe('/v1/market/prices')
      return marketReply({
        chainId: body.chainId, provider: 'alchemy',
        prices: body.tokens.map((address: string) => ({
          address, priceUsd: '0.5', provider: 'alchemy', observedAt: new Date().toISOString(),
        })),
        missingTokens: [], capturedAt: new Date().toISOString(),
      })
    }
    if (url.hostname === 'api-public.streamflow.finance') return streamflowReply()
    if (url.hostname === 'api.dexscreener.com' || url.hostname === 'api.geckoterminal.com') return reply([])
    throw Error(`Unexpected portfolio request: ${url.href}`)
  })
  const result = await portfolio.readPortfolioTokens([], [ethOwner], undefined, getToken)
  expect(result.tokens).toHaveLength(chains.length)
  for (const [network, chainId] of chains) {
    const token = result.tokens.find(row => row.network === network)!
    expect(token).toMatchObject({
      contract: contracts.get(chainId), amount: '2', decimals: 6, symbol: `T${chainId}`,
      marketPrice: { network, address: contracts.get(chainId), priceUsd: 0.5, provider: 'alchemy' },
    })
    expect(portfolio.valuePortfolioToken(token).usd).toBe(1)
  }
  expect(calls.filter(call => call.path.endsWith('/market/assets'))).toHaveLength(chains.length)
  expect(calls.filter(call => call.path.endsWith('/market/prices'))).toHaveLength(chains.length)
  expect(calls.every(call => call.authorization === 'Bearer fixture-user-access-token')).toBe(true)
})
