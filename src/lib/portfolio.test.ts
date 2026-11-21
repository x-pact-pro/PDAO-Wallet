import { afterEach, beforeAll, expect, it, vi } from 'vitest'

const owner = 'fixture-owner'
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

it('shows a partial positive token result when just one token program responds', async () => {
  const portfolio = await configure((_method, params) => {
    if ((params[1] as { programId: string }).programId.startsWith('Tokenz')) throw new Error('Unavailable')
    const entry = { account: { data: { parsed: { info: { mint: 'test-mint', tokenAmount: { amount: '1', decimals: 9 } } } } } }
    return { value: [entry, entry] }
  })
  const result = await portfolio.readSolanaTokenBalances([owner, owner])
  expect(result).toMatchObject({ addresses: 1, checked: 0, failed: 1, successfulReads: 1, tokens: [{ amount: '0.000000002', owners: 1, accounts: 2 }] })
})
