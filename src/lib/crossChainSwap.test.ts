import bs58 from 'bs58'
import { afterEach, expect, it, vi } from 'vitest'
import { deBridgeHandoff, displaySwapUnits, estimateCrossChain, makeSwapTerms, nativeAsset, oppositeChain, readCrossChainOrder, saveTrackedOrder, trackedOrders, type SwapChain } from './crossChainSwap'

const receivers = { ethereum: '0x1234567890123456789012345678901234567890', solana: 'GVe1Qk4URHrxoY2wMGHLLWw9s8BbhtTYW4vkiRDZfz69' }
const circle = { solana: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', ethereum: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' }
const now = 1_795_000_000_000
const id = '0x' + 'ab'.repeat(32)
function terms(source: SwapChain) { return makeSwapTerms(source, source === 'ethereum' ? '0.01' : '0.2', receivers[oppositeChain(source)]) }
function body(source: SwapChain) {
  const from = nativeAsset[source], to = nativeAsset[oppositeChain(source)], input = terms(source).input
  return { estimation: { srcChainTokenIn: { address: from.token, chainId: from.id, decimals: from.decimals, amount: input, mutatedWithOperatingExpense: false },
    dstChainTokenOut: { address: to.token, chainId: to.id, decimals: to.decimals, amount: '12345678', maxTheoreticalAmount: '99999999999' },
    costsDetails: [{ type: 'DlnProtocolFee', chain: String(from.id), tokenIn: circle[source], tokenOut: circle[source], payload: { feeAmount: '4567' } }] },
    fixFee: '100000', protocolFee: '4567', tx: { to: 'untrusted', data: 'opaque' }, orderId: 'untrusted', url: 'https://example.invalid/' }
}
const response = (data: unknown, headers?: HeadersInit) => Response.json(data, { headers })
afterEach(() => vi.restoreAllMocks())
it.each(['solana', 'ethereum'] as const)('estimates the exact %s native pair, preserves USD-independent fees and constructs only the documented external handoff', async source => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const intent = terms(source), from = nativeAsset[source], to = nativeAsset[oppositeChain(source)]
  const request = vi.fn<typeof fetch>().mockResolvedValue(response(body(source)))
  const quote = await estimateCrossChain(intent, undefined, request)
  const [url, options] = request.mock.calls[0]
  expect(String(url).split('?')[0]).toBe('https://dln.debridge.finance/v1.0/dln/order/create-tx')
  expect(Object.fromEntries(new URL(String(url)).searchParams)).toEqual({ srcChainId: String(from.id), srcChainTokenIn: from.token,
    srcChainTokenInAmount: intent.input, dstChainId: String(to.id), dstChainTokenOut: to.token, dstChainTokenOutAmount: 'auto',
    dstChainTokenOutRecipient: intent.recipient, prependOperatingExpenses: 'false' })
  expect(options).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
  expect(quote).toMatchObject({ ...intent, output: '12345678', fixedFee: '100000', costs: [`Protocol fee · 0.004567 USDC (${source})`] })
  expect(JSON.stringify(quote)).not.toMatch(/opaque|untrusted|example.invalid|orderId/)
  const app = new URL(deBridgeHandoff(quote))
  expect(app.origin + app.pathname).toBe('https://app.debridge.com/deswap')
  expect(Object.fromEntries(app.searchParams)).toEqual({ inputChain: String(from.id), inputCurrency: from.token, outputChain: String(to.id), outputCurrency: to.token,
    address: intent.recipient, amount: displaySwapUnits(intent.input, from.decimals) })
  expect(() => deBridgeHandoff(quote, now + 30000)).toThrow(/expired/)
  expect(() => deBridgeHandoff({ ...quote, expiresAt: now + 999999 }, now)).toThrow(/expired/)
})
it('preserves atomic precision including sizes beyond Number; rejects wrong-chain, noncanonical and sentinel addresses', () => {
  expect(makeSwapTerms('ethereum', '0.009007199254740993', receivers.solana).input).toBe('9007199254740993')
  expect(makeSwapTerms('solana', '0.000000001', receivers.ethereum).input).toBe('1')
  for (const [source, value, recipient] of [['ethereum', '1', nativeAsset.solana.token], ['solana', '1', nativeAsset.ethereum.token],
    ['solana', '1', receivers.solana], ['ethereum', '1', receivers.ethereum], ['solana', '0.0000000001', receivers.ethereum],
    ['solana', '18446744073.709551616', receivers.ethereum], ['ethereum', '0', receivers.solana], ['ethereum', '1e3', receivers.solana]] as const) {
    expect(() => makeSwapTerms(source, value, recipient)).toThrow()
  }
})
it.each(['destination', 'source amount', 'fee mismatch', 'fee asset', 'missing fee', 'malformed fee', 'age', 'zero', 'http', 'cancel'])('rejects %s without returning an actionable estimate', async bad => {
  const data = body('ethereum'), ctrl = new AbortController()
  if (bad === 'destination') data.estimation.dstChainTokenOut.chainId = 1
  if (bad === 'source amount') data.estimation.srcChainTokenIn.amount = '90'
  if (bad === 'fee mismatch') data.protocolFee = '90'
  if (bad === 'fee asset') data.estimation.costsDetails[0].tokenOut = nativeAsset.ethereum.token
  if (bad === 'missing fee') data.estimation.costsDetails = []
  if (bad === 'malformed fee') data.estimation.costsDetails.push({ ...data.estimation.costsDetails[0], type: 'TakerMargin', payload: { feeAmount: '-1' } })
  if (bad === 'zero') data.estimation.dstChainTokenOut.amount = '0'
  await expect(estimateCrossChain(terms('ethereum'), ctrl.signal, async () => {
    if (bad === 'cancel') ctrl.abort()
    return bad === 'http' ? new Response(null, { status: 429 }) : response(data, bad === 'age' ? { age: '31' } : {})
  })).rejects.toThrow()
})
function order() { return { orderId: { stringValue: id }, giveOfferWithMetadata: { chainId: { stringValue: '1' } },
  takeOfferWithMetadata: { chainId: { stringValue: '7565164' } }, receiverDst: { stringValue: receivers.solana }, state: 'Fulfilled',
  fulfilledDstEventMetadata: { transactionHash: { stringValue: bs58.encode(new Uint8Array(64).fill(42)) } }, createdSrcEventMetadata: { transactionHash: { stringValue: '0x' + 'dc'.repeat(32) } } } }
it('binds tracked public IDs and chain pair, returns provider events separately from native recipient delivery', async () => {
  const data = order(); const read = () => readCrossChainOrder(id, undefined, async u => {
    expect(String(u)).toBe(`https://dln-api.debridge.finance/api/Orders/${id}`); return response(data)
  })
  expect(await read()).toMatchObject({ source: 'ethereum', id, recipient: receivers.solana, state: 'Solver reported fulfillment',
    destinationTx: data.fulfilledDstEventMetadata.transactionHash.stringValue, sourceTx: data.createdSrcEventMetadata.transactionHash.stringValue })
  data.fulfilledDstEventMetadata.transactionHash.stringValue = 'https://example.org'; data.state = 'Unrecognized'
  expect(await read()).toMatchObject({ state: 'Unrecognized provider state', destinationTx: null })
  data.giveOfferWithMetadata.chainId.stringValue = '137'; await expect(read()).rejects.toThrow(/matching/)
  data.giveOfferWithMetadata.chainId.stringValue = '1'; data.orderId.stringValue = '0x' + 'ff'.repeat(32); await expect(read()).rejects.toThrow(/matching/)
  await expect(readCrossChainOrder('bad id', undefined, () => { throw new Error('network') })).rejects.toThrow(/32-byte/)
})
it('retains checked IDs across reload, deduplicates across casing and bounds history within the wallet profile', () => {
  const map = new Map<string, string>()
  const storage = { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value) } }
  saveTrackedOrder('alice', id, storage); saveTrackedOrder('alice', id.toUpperCase(), storage)
  expect(trackedOrders('alice', storage)).toEqual([id]); expect(trackedOrders('bob', storage)).toEqual([])
  for (let i = 0; i < 20; i++) saveTrackedOrder('alice', '0x' + i.toString(16).padStart(64, '0'), storage)
  expect(trackedOrders('alice', storage)).toHaveLength(12); expect(trackedOrders('alice', storage)).not.toContain(id)
  expect(() => saveTrackedOrder('', id, storage)).toThrow(); expect(trackedOrders('alice', { getItem: () => '{bad' })).toEqual([])
})

it('renders the normal app mount with explicit external approval and separate order lookup, without an automatic quote', async () => {
  const { createElement } = await import('react'), { renderToStaticMarkup } = await import('react-dom/server')
  const { CrossChainSwap } = await import('../CrossChainSwap')
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network access'))
  const html = renderToStaticMarkup(createElement(CrossChainSwap, { accountScope: 'guest', solanaAddress: receivers.solana }))
  expect(html).toContain('Ethereum ETH → Solana SOL'); expect(html).toContain('Solana SOL → Ethereum ETH')
  expect(html).toContain('Get deBridge estimate'); expect(html).toContain('Check order status'); expect(html).toContain(receivers.solana)
  expect(html).not.toContain('href='); expect(fetch).not.toHaveBeenCalled()
})
