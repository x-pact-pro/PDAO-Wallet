import { afterEach, describe, expect, it, vi } from 'vitest'
import { explainPublicBalance, publicBalanceAnalysisPrompt, publicBalanceFact, readAgentPublicBalance } from './agentPublicBalance'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN } from './assistantBilling'

const now = 1_795_363_200_000
const solana = '11111111111111111111111111111111'
const ethereum = '0x0000000000000000000000000000000000000001'
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const hash = '0x' + 'a'.repeat(64)
const block = { hash, number: '0x2a', timestamp: '0x' + (now / 1000 - 800).toString(16) }
const defaults: Record<string, unknown> = {
  getGenesisHash: genesis, getBalance: { value: 0, context: { slot: 7 } }, getBlockTime: now / 1000 - 3,
  eth_chainId: '0x1', eth_getBlockByNumber: block, eth_getBalance: '0x1',
}
afterEach(() => vi.unstubAllGlobals())
function fixture(overrides: Record<string, unknown> = {}) {
  const replies = { ...defaults, ...overrides }
  const calls: { method: string; params: unknown[] }[] = []
  const request = vi.fn<typeof fetch>(async (url, options) => {
    const { id, method, params } = JSON.parse(String(options?.body))
    expect(url).toBe(method.startsWith('eth_') ? 'https://ethereum-rpc.publicnode.com' : 'https://solana-rpc.publicnode.com')
    expect(options).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' })
    calls.push({ method, params })
    if (!(method in replies)) throw new Error('Unexpected RPC method')
    let body = JSON.stringify({ jsonrpc: '2.0', id, result: replies[method] })
    body = body.replace('"exact-u64"', '18446744073709551615')
    return new Response(body)
  })
  const signal = new AbortController().signal
  return { calls, request, readSol: () => readAgentPublicBalance('solana', solana, signal, request, () => now),
    readEth: () => readAgentPublicBalance('evm', ethereum, signal, request, () => now) }
}

describe('PDAO Agent public balance', () => {
  it('reads exact lamports and time at the same finalized slot, keeping the address out of model input', async () => {
    const f = fixture({ getBalance: { value: 'exact-u64', context: { slot: 7 } } })
    const balance = await f.readSol()
    expect(f.calls).toEqual([{ method: 'getGenesisHash', params: [] },
      { method: 'getBalance', params: [solana, { commitment: 'finalized' }] }, { method: 'getBlockTime', params: [7] }])
    expect(balance).toMatchObject({ rawUnits: 18446744073709551615n, height: '7', observedAt: now })
    expect(balance).not.toHaveProperty('address')
    expect(publicBalanceFact(balance)).toBe('Solana mainnet native balance at finalized slot 7: 18446744073.709551615 SOL (18446744073709551615 lamports).')
    expect(publicBalanceAnalysisPrompt(balance, now)).toContain(publicBalanceFact(balance))
    expect(publicBalanceAnalysisPrompt(balance, now)).not.toContain(solana)
  })
  it('binds the ETH read to the finalized canonical hash and validates mainnet on both reads', async () => {
    const f = fixture()
    const snapshot = await f.readEth()
    expect(f.calls.map(c => c.method)).toEqual(['eth_chainId', 'eth_getBlockByNumber', 'eth_chainId', 'eth_getBalance'])
    expect(f.calls[1].params).toEqual(['finalized', false])
    expect(f.calls[3].params).toEqual([ethereum, { blockHash: hash, requireCanonical: true }])
    expect(snapshot).toMatchObject({ rawUnits: 1n, height: '42', source: 'ethereum-rpc.publicnode.com' })
    expect(publicBalanceFact(snapshot)).toBe('Ethereum mainnet native balance at finalized block 42: 0.000000000000000001 ETH (1 wei).')
    expect(publicBalanceAnalysisPrompt(snapshot, now)).toContain(publicBalanceFact(snapshot))
    expect(publicBalanceAnalysisPrompt(snapshot, now)).not.toContain(ethereum)
  })
  it('prefers the authenticated Alchemy-backed Solana route for signed-in balance reads', async () => {
    vi.stubGlobal('window', { PDAO_CONFIG: { walletApi: { origin: BILLING_API_ORIGIN, jupiterTradeRpc: true }, publicRpc: {} } })
    const calls: string[] = []
    const request = vi.fn<typeof fetch>(async (url, options) => {
      expect(url).toBe(`${BILLING_API_ORIGIN}/v1/trade/solana-rpc`)
      expect(new Headers(options?.headers).get('authorization')).toBe('Bearer session-token')
      const { id, method } = JSON.parse(String(options?.body))
      calls.push(method)
      const result = method === 'getGenesisHash' ? genesis : method === 'getBalance'
        ? { value: 25, context: { slot: 7 } } : now / 1000 - 3
      return Response.json({ jsonrpc: '2.0', id, result })
    })
    const getToken = vi.fn(async (options: { authorizationParams: { audience: string } }) => {
      expect(options.authorizationParams.audience).toBe(BILLING_API_AUDIENCE)
      return 'session-token'
    })
    const result = await readAgentPublicBalance('solana', solana, new AbortController().signal, request, () => now, getToken)
    expect(result.rawUnits).toBe(25n)
    expect(calls).toEqual(['getGenesisHash', 'getBalance', 'getBlockTime'])
    expect(request).toHaveBeenCalledTimes(3)
  })
  it('preserves an observed zero and closes the share path when the snapshot ages', async () => {
    const value = await fixture().readSol()
    expect(publicBalanceFact(value)).toContain('0.0 SOL (0 lamports).')
    expect(explainPublicBalance(value, null).content).toContain('reported no native balance')
    expect(() => publicBalanceAnalysisPrompt(value, now + 301_000)).toThrow(/stale/)
  })
  it.each([
    ['0x0', '0.0 ETH (0 wei)'],
    ['0x20000000000001', '0.009007199254740993 ETH (9007199254740993 wei)'],
    ['0x' + 'f'.repeat(64), '115792089237316195423570985008687907853269984665640564039457.584007913129639935 ETH (115792089237316195423570985008687907853269984665640564039457584007913129639935 wei)'],
  ])('keeps the exact Ethereum quantity for %s', async (quantity, expected) => {
    const observation = await fixture({ eth_getBalance: quantity }).readEth()
    expect(publicBalanceFact(observation)).toContain(expected)
    expect(publicBalanceAnalysisPrompt(observation, now)).toContain(expected)
    expect(publicBalanceAnalysisPrompt(observation, now)).not.toContain(ethereum)
  })
  it('shows and shares one source lamport for the finalized-slot regression', async () => {
    const observation = await fixture({ getBalance: { value: 1, context: { slot: 472620790 } } }).readSol()
    const fact = 'Solana mainnet native balance at finalized slot 472620790: 0.000000001 SOL (1 lamport).'
    expect(publicBalanceFact(observation)).toBe(fact)
    expect(publicBalanceAnalysisPrompt(observation, now)).toContain(fact)
    expect(publicBalanceAnalysisPrompt(observation, now)).not.toContain(solana)
    expect(explainPublicBalance(observation, '["ownership","snapshot"]')).toEqual({
      label: 'PDAO Agent · selected context',
      content: 'This is the smallest nonzero amount of this native asset. A public balance alone cannot tell you who controls the account or who can spend from it. This balance was recorded at the displayed point in the chain. A later read can show a different balance.',
    })
  })
  it.each([
    '0.000000001 SOL equals 0.1 lamports.', 'That is a tenth of a lamport.', '["tokens","0.1 lamports"]',
    '["snapshot"] but the account holds 10 SOL', '{"topics":["tokens"],"balance":"0.1"}',
    '["ownership","ownership"]', '["__proto__"]', '["constructor"]', '[]', '["tokens","activity","snapshot"]',
    '0'.repeat(900), null,
  ])('discards the entire untrusted model reply for %j', async answer => {
    const observation = await fixture().readEth()
    expect(explainPublicBalance(observation, answer)).toEqual({
      label: 'Wallet explanation',
      content: 'This is the smallest nonzero amount of this native asset. This read covers the native asset. You would need separate reads to see any token holdings. The balance alone cannot tell you how it got there. You would need transaction history to understand changes.',
    })
  })
  it.each([
    ['solana', { getGenesisHash: 'different chain' }], ['solana', { getBlockTime: null }],
    ['solana', { getBalance: { value: -1, context: { slot: 7 } } }], ['solana', { getBlockTime: now / 1000 - 400 }],
    ['evm', { eth_chainId: '0x89' }], ['evm', { eth_getBalance: '0x01' }],
    ['evm', { eth_getBlockByNumber: { ...block, hash: '0xab' } }],
    ['evm', { eth_getBlockByNumber: { ...block, timestamp: '0x1' } }],
  ] as const)('fails closed on %s invalid or stale evidence', async (chain, overrides) => {
    const f = fixture(overrides)
    await expect(chain === 'solana' ? f.readSol() : f.readEth()).rejects.toThrow()
  })
  it('rejects invalid inputs and a cancelled read before network access', async () => {
    const f = fixture()
    for (const chain of ['solana', 'evm'] as const) {
      await expect(readAgentPublicBalance(chain, 'private note or recovery phrase', new AbortController().signal, f.request)).rejects.toThrow()
    }
    await expect(readAgentPublicBalance('evm', ethereum, AbortSignal.abort(), f.request)).rejects.toThrow()
    expect(f.request).not.toHaveBeenCalled()
  })
})
