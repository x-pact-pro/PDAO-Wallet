import { expect, it, vi } from 'vitest'
import { createContractPriceReader, effectiveContractPrice, tokenImageUrl, type ContractPriceAsset } from './contractPrices'

const base = '0x' + 'ab'.repeat(20), counter = '0x' + 'cd'.repeat(20), pool = '0x' + '12'.repeat(20)
const asset: ContractPriceAsset = { network: 'ethereum', address: base, decimals: 6 }
const activity = { m5: { buys: 1, sells: 0 } }
const at = 1_795_000_000_000
const tokenLink = (addr: string) => ({ data: { type: 'token', id: 'eth_' + addr } })
const json = (body: unknown, headers?: HeadersInit) => Response.json(body, { headers })
function gecko(price = '2') {
  const id = `eth_${pool}`
  return { data: [{ type: 'token', id: 'eth_' + base, attributes: { address: base, decimals: 6, symbol: 'TEST', price_usd: '999', total_reserve_in_usd: '1e12' },
    relationships: { top_pools: { data: [{ type: 'pool', id }] } } }], included: [{ type: 'pool', id,
    attributes: { address: pool, quote_token_price_usd: price, base_token_price_usd: '999', reserve_in_usd: '30000', transactions: activity },
    relationships: { base_token: tokenLink(counter), quote_token: tokenLink(base), dex: { data: { type: 'dex', id: 'uniswap_v3' } } } }] }
}
function dex(price = '2.2') {
  return { chainId: 'ethereum', baseToken: { address: base.toUpperCase().replace('0X', '0x') }, quoteToken: { address: counter }, pairAddress: pool,
    dexId: 'uniswap', priceUsd: price, liquidity: { usd: 50000 }, txns: activity, pairCreatedAt: 1 }
}
function setup(g: () => Response, d: () => Response, pools: () => Response = () => json({ data: [] })) {
  let time = at
  const fetchImpl = vi.fn(async (input, init) => {
    const url = new URL(String(input))
    expect(init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store' })
    if (url.hostname === 'api.geckoterminal.com') {
      if (url.pathname.endsWith('/pools')) { expect(url.search).toBe('?page=1'); return pools() }
      expect(url.search).toBe('?include=top_pools'); return g()
    }
    expect(url.hostname).toBe('api.dexscreener.com'); return d()
  })
  const read = createContractPriceReader({ fetchImpl, now: () => time })
  return { fetchImpl, read, setTime: (next: number) => { time = next } }
}

it('binds the correct USD price to chain, exact token side and pool; both providers may observe the same venue', async () => {
  const { read, fetchImpl } = setup(() => json(gecko()), () => json([dex(), { ...dex('999'), liquidity: { usd: 27000 }, pairAddress: counter }]))
  const [quote, duplicate] = await read([asset, { ...asset, address: base.toUpperCase() }])
  expect(quote).toEqual(duplicate)
  expect(fetchImpl).toHaveBeenCalledTimes(2)
  expect(quote).toMatchObject({ address: base, network: 'ethereum', currency: 'USD', decimals: 6, status: 'verified', priceUsd: 2.1, observedAt: at,
    sources: [{ provider: 'GeckoTerminal', priceUsd: 2, liquidityUsd: 30000, venue: 'uniswap_v3', poolAddress: pool, timeBasis: 'retrieved' },
      { provider: 'DEX Screener', priceUsd: 2.2, liquidityUsd: 50000, venue: 'uniswap', poolAddress: pool }] })
})

it('keeps both disagreeing indications and withholds the USD aggregate above the 10% spread', async () => {
  const { read } = setup(() => json(gecko('1')), () => json([dex('1.100001')]))
  const [result] = await read([asset]); expect(result).toMatchObject({ status: 'divergent', priceUsd: null })
  expect(result.sources.map(s => s.priceUsd)).toEqual([1, 1.100001])
})

it.each(['0', '-1', 'NaN', 'Infinity', '1e-999', '2 USD', ''])('does not count an unusable price (%s) as zero or corroboration', async value => {
  const { read } = setup(() => json(gecko(value)), () => json([dex(value)]))
  expect((await read([asset]))[0]).toMatchObject({ status: 'unavailable', priceUsd: null, metadata: { symbol: 'TEST' } })
})

it('rejects thin, inactive, wrong-chain, unrelated and quote-side-only DEX rows', async () => {
  const g = gecko(); g.included[0].attributes.reserve_in_usd = '24999.99'
  const { read } = setup(() => json(g), () => json([{ ...dex(), chainId: 'base' }, { ...dex(), txns: { m5: { buys: 0, sells: 0 } } },
    { ...dex(), baseToken: { address: counter }, quoteToken: { address: base } }, { ...dex(), pairAddress: 'https://example.org/' }, { ...dex(), liquidity: { usd: 24_999 } }]))
  expect((await read([asset]))[0].status).toBe('unavailable')
})

const dexLogo = 'https://cdn.dexscreener.com/cms/images/' + 'e7'.repeat(32) + '?width=800&height=800&quality=95&format=auto'
const geckoLogo = 'https://coin-images.coingecko.com/coins/images/29850/large/pepe-token.jpeg?1696528776'
const heliusLogo = 'https://cdn.helius-rpc.com/cdn-cgi/image//https://assets.example/token.png'

it('gets artwork from the exact DEX base token, even without a qualified USD price, and retains the Gecko alternative', async () => {
  const g = gecko()
  Object.assign(g.data[0].attributes, { image_url: geckoLogo })
  const thin = { ...dex(), liquidity: { usd: 90 }, info: { imageUrl: dexLogo } }
  const { read } = setup(() => json(g), () => json([thin, dex('2.1')]))
  const [good, wrongUnits] = await read([asset, { ...asset, decimals: 9 }])
  expect(good).toMatchObject({ metadata: { symbol: 'TEST', imageUrl: dexLogo, fallbackImageUrl: geckoLogo },
    status: 'verified', sources: [{ priceUsd: 2 }, { priceUsd: 2.1 }] })
  expect(wrongUnits.metadata).toBeUndefined()
  const noPrices = setup(() => json({ data: [] }), () => json([thin]))
  expect((await noPrices.read([asset]))[0]).toMatchObject({ metadata: { imageUrl: dexLogo }, priceUsd: null, status: 'unavailable' })
})

it('retains Gecko when a DEX logo belongs to a different chain, token, side or invalid pool', async () => {
  const g = gecko()
  Object.assign(g.data[0].attributes, { image_url: geckoLogo })
  const pair = { ...dex(), info: { imageUrl: dexLogo } }
  const rows = [{ ...pair, chainId: 'base' }, { ...pair, baseToken: { address: counter }, quoteToken: { address: base } },
    { ...pair, quoteToken: { address: base } }, { ...pair, pairAddress: 'invalid' },
    { ...dex(), info: { header: dexLogo, openGraph: dexLogo, imageUrl: 'https://outside.example/token.png' } }]
  const { read } = setup(() => json(g), () => json(rows))
  expect((await read([asset]))[0].metadata).toEqual({ symbol: 'TEST', imageUrl: geckoLogo, name: undefined })
})

it('keeps a Solana mint case-sensitive and selects artwork from the most liquid eligible pictured base row', async () => {
  const mint = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump'
  const wsol = 'So11111111111111111111111111111111111111112'
  const row = { ...dex(), chainId: 'solana', baseToken: { address: mint }, quoteToken: { address: wsol },
    pairAddress: 'Ajx72ydLkFTh8HYjUhfjvvAxRqhf1KpAfakJMq8bu8Bu', info: { imageUrl: dexLogo } }
  const weaker = { ...row, liquidity: { usd: 26_000 }, info: { imageUrl: dexLogo.replace('e7', 'b0') } }
  for (const rows of [[row, weaker], [weaker, row]]) {
    const { read } = setup(() => json({ data: [] }), () => json(rows))
    const [good, differentCase] = await read([{ network: 'solana', address: mint }, { network: 'solana', address: mint.replace('pump', 'PumP') }])
    expect(good.metadata?.imageUrl).toBe(dexLogo)
    expect(differentCase.metadata).toBeUndefined()
  }
})

it('accepts only publisher-bound HTTPS artwork and rejects credentials, proxies and untrusted URLs', () => {
  expect(tokenImageUrl(dexLogo, 'DEX Screener')).toBe(dexLogo)
  expect(tokenImageUrl(geckoLogo, 'GeckoTerminal')).toBe(geckoLogo)
  expect(tokenImageUrl(heliusLogo)).toBe(heliusLogo)
  expect(tokenImageUrl(dexLogo, 'GeckoTerminal')).toBeUndefined()
  expect(tokenImageUrl(geckoLogo, 'DEX Screener')).toBeUndefined()
  for (const bad of [dexLogo.replace('https:', 'http:'), dexLogo.replace('//', '//user:password@'),
    dexLogo.replace('.com/', '.com.example/'), dexLogo.replace('.com/', '.com:8081/'), dexLogo.replace('/cms/images/', '/proxy/'),
    dexLogo + '&url=https://other.example', dexLogo + '&apiKey=test', dexLogo + '#fragment', 'data:image/svg+xml,test', 'blob:https://example/a',
    'https://coin-images.coingecko.com@example.org/image.png', 'https://user:pass@assets.geckoterminal.com/image.png',
    heliusLogo.replace('cdn.helius-rpc.com', 'cdn.helius-rpc.com.example'),
    heliusLogo.replace('/cdn-cgi/image//https://', '/proxy//https://'), heliusLogo + '?url=https://outside.example/image.png']) {
    expect(tokenImageUrl(bad)).toBeUndefined()
  }
})

it.each(['wrong side', 'wrong network', 'unlinked', 'duplicate', 'inactive'])('rejects Gecko pool mismatch %s and preserves eligible DEX fallback', async variant => {
  const g = gecko()
  if (variant === 'wrong side') g.included[0].relationships.quote_token = tokenLink(counter)
  if (variant === 'wrong network') g.included[0].relationships.base_token.data.id = 'base_' + counter
  if (variant === 'unlinked') g.data[0].relationships.top_pools.data = []
  if (variant === 'duplicate') g.data.push({ ...g.data[0] })
  if (variant === 'inactive') g.included[0].attributes.transactions = { m5: { buys: 0, sells: 0 } }
  const { read } = setup(() => json(g), () => json([dex()]))
  expect((await read([asset]))[0]).toMatchObject({ status: 'single-source', priceUsd: 2.2 })
})

it('binds each caller’s decimals independently of shared address cache and preserves address-only estimates', async () => {
  const { read, fetchImpl } = setup(() => json(gecko()), () => json([dex()]))
  const [bad, unknown, good, invalid] = await read([{ ...asset, decimals: 9 }, { ...asset, decimals: null }, asset, { ...asset, decimals: -1 }])
  expect([bad.status, unknown.status, good.status, invalid.status]).toEqual(['unavailable', 'verified', 'verified', 'unavailable'])
  expect(bad.metadata).toBeUndefined(); expect(unknown.decimals).toBe(6)
  await read([asset]); expect(fetchImpl).toHaveBeenCalledTimes(2)
})

it('ages HTTP date/Age and open-screen observations independently, rejecting invalid or far-future headers', async () => {
  const { read } = setup(() => json(gecko(), { age: '290' }), () => json([dex()], { date: new Date(at - 1_000).toUTCString() }))
  const [both] = await read([asset]); expect(both.observedAt).toBe(at - 290_000)
  const later = effectiveContractPrice(both, at + 11_000)
  expect(later).toMatchObject({ status: 'single-source', priceUsd: 2.2, observedAt: at - 1000, sources: [{ status: 'stale' }, { status: 'current' }] })
  expect(effectiveContractPrice(later, at + 300_000)).toMatchObject({ status: 'stale', priceUsd: null })
  const invalid = setup(() => json(gecko(), { age: '-5' }), () => json([dex()], { date: new Date(at + 61_000).toUTCString() }))
  expect((await invalid.read([asset]))[0].status).toBe('unavailable')
})

it('retries unavailable providers independently, preserves last read time on failure, and clears an authoritative empty response', async () => {
  let g = () => json(gecko()), d = () => new Response(null, { status: 429 })
  const { read, setTime, fetchImpl } = setup(() => g(), () => d())
  expect((await read([asset]))[0].status).toBe('single-source')
  d = () => json([dex()]); setTime(at + 11_000)
  const [both] = await read([asset]); expect(both.status).toBe('verified'); expect(both.observedAt).toBe(at); expect(fetchImpl).toHaveBeenCalledTimes(3)
  g = () => new Response(null, { status: 503 }); d = () => json([]); setTime(at + 42_000)
  const [failed] = await read([asset]); expect(failed).toMatchObject({ priceUsd: null, status: 'stale', sources: [{ observedAt: at, priceUsd: 2, status: 'stale' }, { priceUsd: null }] })
  g = () => json({ data: [] }); setTime(at + 53_000); expect((await read([asset]))[0].status).toBe('unavailable')
})

it('isolates networks, preserves input order, bounds individual GETs and never forwards invalid addresses', async () => {
  const { read, fetchImpl } = setup(() => json({ data: [] }), () => json([]))
  const assets = Array.from({ length: 63 }, (_, i) => ({ ...asset, address: `0x${(i + 1).toString(16).padStart(40, '0')}` }))
  const sol: ContractPriceAsset = { network: 'solana', address: 'So11111111111111111111111111111111111111112' }
  const inputs = [...assets, sol, { ...asset, address: 'someone@example.org' }]
  const result = await read(inputs)
  expect(result.map(q => q.address)).toEqual(inputs.map(a => a.address)); expect(fetchImpl).toHaveBeenCalledTimes(8)
  for (const [url] of fetchImpl.mock.calls) {
    const path = new URL(String(url)).pathname
    expect(path.split('/').at(-1)!.split(',').length).toBeLessThanOrEqual(30)
    expect(path).not.toMatch(/example/)
  }
  await expect(read(Array(181).fill(asset))).rejects.toThrow('180')
})

it('discards late results after cancellation and lets a separate caller obtain/cache the price', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const fetchImpl = vi.fn(async (url: RequestInfo | URL) => { await pending; return String(url).includes('gecko') ? json(gecko()) : json([dex()]) })
  const read = createContractPriceReader({ fetchImpl, now: () => at })
  const controller = new AbortController(), first = read([asset], controller.signal)
  controller.abort(); release()
  await expect(first).rejects.toMatchObject({ name: 'AbortError' }); expect(fetchImpl).toHaveBeenCalledTimes(2)
  await expect(read([asset])).resolves.toMatchObject([{ status: 'verified' }]); expect(fetchImpl).toHaveBeenCalledTimes(4)
  await read([asset]); expect(fetchImpl).toHaveBeenCalledTimes(4)
})

function inactiveBulk() {
  const bulk = gecko('1000'); bulk.included[0].attributes.transactions = { m5: { buys: 0, sells: 0 } }
  return json(bulk)
}
it('recovers an exact quote-side token from page one, discards unrelated/dead pools and selects the deepest qualifying pool', async () => {
  const gold = gecko('2').included[0], other = '0x' + 'ba'.repeat(20)
  const make = (address: string, reserve: number, price: number) => ({ ...gold, id: 'eth_' + address,
    attributes: { ...gold.attributes, address, reserve_in_usd: String(reserve), quote_token_price_usd: String(price) } })
  const rows = [gold, make(other, 90000, 2.1), { ...make('0x' + 'fc'.repeat(20), 1e9, 999), relationships: { ...gold.relationships, quote_token: tokenLink(other) } },
    { ...make('0x' + 'de'.repeat(20), 1e9, 900), attributes: { ...gold.attributes, address: '0x' + 'de'.repeat(20), transactions: { m5: { buys: 0, sells: 0 } } } }]
  const { read, fetchImpl } = setup(inactiveBulk, () => json([dex()]), () => json({ data: rows }, { age: '10' }))
  const [a] = await read([asset, asset]); expect(fetchImpl).toHaveBeenCalledTimes(3)
  expect(a).toMatchObject({ status: 'verified', observedAt: at - 10000, sources: [{ priceUsd: 2.1, poolAddress: other, liquidityUsd: 90000 }, { priceUsd: 2.2 }] })
  await read([asset]); expect(fetchImpl).toHaveBeenCalledTimes(3)
})
it('limits pool fallback to two input rows, respects decimal mismatches and can reuse bulk metadata on a later explicit lookup', async () => {
  const page = vi.fn(() => json({ data: gecko().included }))
  const { read } = setup(inactiveBulk, () => json([dex()]), page)
  const batch = await read([asset, { ...asset, address: counter }, { ...asset, address: pool }]); expect(batch[0].status).toBe('single-source')
  await read([{ ...asset, decimals: 8 }]); expect(page).toHaveBeenCalledTimes(0)
  expect((await read([asset]))[0].status).toBe('verified'); expect(page).toHaveBeenCalledTimes(1)
})
it.each(['unmatched', 'duplicate', 'overlong', 'rate-limited'])('retains single source on %s explicit pool page', async variant => {
  const rows = gecko().included
  if (variant === 'unmatched') rows[0].relationships.quote_token = tokenLink(pool)
  if (variant === 'duplicate') rows.push({ ...rows[0] })
  const { read } = setup(inactiveBulk, () => json([dex()]), () => variant === 'rate-limited' ? new Response(null, { status: 429 }) : json({ data: variant === 'overlong' ? Array(21).fill(rows[0]) : rows }))
  expect((await read([asset]))[0]).toMatchObject({ status: 'single-source', priceUsd: 2.2, sources: [{ priceUsd: null }, { priceUsd: 2.2 }] })
})
