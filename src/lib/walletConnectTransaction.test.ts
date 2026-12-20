import { Wallet } from 'ethers'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WalletConnectEvmReviewDetails } from '../WalletConnectEvmReview'
import * as vault from './walletVault'
import { ARC_MIN_MAX_FEE_PER_GAS, maxEvmFeePerGas, reviewEvmFees } from './evmFees'
import { createNativeRpc } from './nativeSend'
import {
  assertWalletConnectReviewCurrent,
  assertWalletConnectEvmRequestActive,
  beginWalletConnectTransactionJournal,
  enrichWalletConnectEvmReview,
  findWalletConnectTransactionJournal,
  isWalletConnectSessionTopicRetired,
  parseWalletConnectEvmRequest,
  prepareWalletConnectEvmReview,
  pruneWalletConnectTransactionJournal,
  retireWalletConnectSessionTopic,
  submitWalletConnectEvmTransaction,
  updateWalletConnectTransactionJournal,
  verifyWalletConnectEvmSignature,
  walletConnectNetwork,
  walletConnectEvmReviewMatchesRequest,
  walletConnectTokenAmount,
  walletConnectTransactionSummary,
  type WalletConnectEvmRequest,
  type WalletConnectTxJournalStorage,
} from './walletConnectTransaction'

const recipient = '0x1111111111111111111111111111111111111111'
const chainId = '0x1'
const chain = 'eip155:1'

afterEach(() => vi.restoreAllMocks())

function parse(params: Record<string, unknown> = {}, expectedFrom = '0x0000000000000000000000000000000000000001') {
  return parseWalletConnectEvmRequest({ method: 'eth_sendTransaction', params: [{ from: expectedFrom, to: recipient, ...params }] }, expectedFrom, chain)
}

function fixtureRpc(balance = '0x3635c9adc5dea00000', overrides: Record<string, unknown> = {}) {
  return createNativeRpc({ solana: [], evm: ['https://fixture.invalid'], evmByNetwork: { ethereum: ['https://fixture.invalid'] } }, async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { method: string; params?: unknown[] }
    const result: Record<string, unknown> = {
      eth_chainId: chainId,
      eth_getBlockByNumber: { gasLimit: '0x1c9c380', baseFeePerGas: '0x3b9aca00' },
      eth_estimateGas: '0x5208',
      eth_getTransactionCount: '0x5',
      eth_getBalance: balance,
      eth_gasPrice: '0x3b9aca00',
      eth_maxPriorityFeePerGas: '0x59682f00',
      ...overrides,
    }
    const value = body.method === 'eth_call' && typeof overrides.eth_call === 'function'
      ? overrides.eth_call(body.params?.[0]) : result[body.method]
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: value }), { status: 200 })
  })
}

class MemoryStorage implements WalletConnectTxJournalStorage {
  private readonly values = new Map<string, string>()
  getItem(key: string) { return this.values.get(key) ?? null }
  setItem(key: string, value: string) { this.values.set(key, value) }
}

describe('WalletConnect EVM transaction requests', () => {
  it('maps only configured WalletConnect EVM networks', () => {
    expect(walletConnectNetwork('eip155:1')).toBe('ethereum')
    expect(walletConnectNetwork('eip155:8453')).toBe('base')
    expect(() => walletConnectNetwork('eip155:10')).toThrow('requested network')
  })

  it('normalizes a valid transfer and its request digest', () => {
    const request = parse({ value: '0xde0b6b3a7640000', chainId })
    expect(request.value).toBe(1_000_000_000_000_000_000n)
    expect(request.to?.toLowerCase()).toBe(recipient)
    expect(request.data).toBe('0x')
    expect(parse({ value: '0xde0b6b3a7640000', chainId })).toEqual(request)
  })

  it('decodes ERC-20 approvals and identifies unlimited allowance before signing', async () => {
    const spender = '0x2222222222222222222222222222222222222222'
    const data = `0x095ea7b3${'0'.repeat(24)}${spender.slice(2)}${'f'.repeat(64)}`
    const request = parse({ to: '0x3333333333333333333333333333333333333333', data })
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', request)

    expect(walletConnectTransactionSummary(review).approval).toEqual({
      token: '0x3333333333333333333333333333333333333333',
      spender,
      amountBaseUnits: ((1n << 256n) - 1n).toString(),
      amount: ((1n << 256n) - 1n).toString(),
      unlimited: true,
    })
  })

  it('marks Permit2 contract calls for explicit review', async () => {
    const request = parse({ to: '0x000000000022d473030f116ddee9f6b43ac78ba3', data: '0x12345678' })
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', request)
    expect(walletConnectTransactionSummary(review).permit2Action).toBe(true)
  })

  it('decodes ERC-20 transfer recipient and exact base-unit amount, then reads decimals for display', async () => {
    const token = '0x3333333333333333333333333333333333333333'
    const recipient = '0x4444444444444444444444444444444444444444'
    const amount = 1_234_567n
    const data = `0xa9059cbb${'0'.repeat(24)}${recipient.slice(2)}${amount.toString(16).padStart(64, '0')}`
    const request = parse({ to: token, data })
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(undefined, {
      eth_call: `0x${6n.toString(16).padStart(64, '0')}`,
    }), 'ethereum', request)
    const review = await enrichWalletConnectEvmReview(fixtureRpc(undefined, {
      eth_call: `0x${6n.toString(16).padStart(64, '0')}`,
    }), prepared)

    expect(review.data).toBe(data)
    expect(walletConnectTransactionSummary(review).erc20Transfer).toEqual({
      method: 'transfer', recipient, token, amountBaseUnits: amount.toString(), decimals: 6,
    })
  })

  it('decodes ERC-20 approval token, spender, and allowance using token decimals', async () => {
    const token = '0x3333333333333333333333333333333333333333'
    const spender = '0x4444444444444444444444444444444444444444'
    const amount = 2_500_000n
    const data = `0x095ea7b3${'0'.repeat(24)}${spender.slice(2)}${amount.toString(16).padStart(64, '0')}`
    const request = parse({ to: token, data })
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(undefined, {
      eth_call: `0x${6n.toString(16).padStart(64, '0')}`,
    }), 'ethereum', request)
    const review = await enrichWalletConnectEvmReview(fixtureRpc(undefined, {
      eth_call: `0x${6n.toString(16).padStart(64, '0')}`,
    }), prepared)

    expect(walletConnectTransactionSummary(review).approval).toEqual({
      token, spender, amountBaseUnits: amount.toString(), decimals: 6, unlimited: false, amount: amount.toString(),
    })
  })

  it('decodes transferFrom with its distinct sender, recipient and full uint256 amount', async () => {
    const sender = '0x2222222222222222222222222222222222222222'
    const token = '0x3333333333333333333333333333333333333333'
    const data = `0x23b872dd${'0'.repeat(24)}${sender.slice(2)}${'0'.repeat(24)}${recipient.slice(2)}${'f'.repeat(64)}`
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ to: token, data }))
    expect(walletConnectTransactionSummary(review).erc20Transfer).toEqual({
      method: 'transferFrom', sender, recipient, token, amountBaseUnits: ((1n << 256n) - 1n).toString(),
    })
  })

  it.each([
    `0xa9059cbb${'f'.repeat(24)}${recipient.slice(2)}${'1'.padStart(64, '0')}`,
    `0x095ea7b3${'f'.repeat(24)}${recipient.slice(2)}${'1'.padStart(64, '0')}`,
    '0xa9059cbb', '0x095ea7b3', '0x12345678',
  ])('keeps unrecognized or malformed calldata visible without an invented decoded amount: %s', async data => {
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ data }))
    const summary = walletConnectTransactionSummary(review)
    expect(summary.erc20Transfer).toBeUndefined()
    expect(summary.approval).toBeUndefined()
    const html = renderToStaticMarkup(createElement(WalletConnectEvmReviewDetails, { review, networkLabel: 'Ethereum' }))
    expect(html).toContain(data)
    expect(html).toContain('Contract actions can move tokens')
  })

  it('normalizes bounded access-list addresses and rejects malformed storage keys', () => {
    const slot = `0x${'ab'.repeat(32)}`
    const request = parse({ type: '0x2', accessList: [[recipient, [slot]]] })
    expect(request.accessList).toEqual([{ address: recipient, storageKeys: [slot] }])
    expect(() => parse({ type: '0x2', accessList: [[recipient, ['0x12']]] })).toThrow('storage key')
  })

  it.each([
    [{ from: '0x0000000000000000000000000000000000000002' }, 'different wallet'],
    [{ chainId: '0x2105' }, 'differs from the connected app session'],
    [{ gasPrice: '0x1', maxFeePerGas: '0x2', maxPriorityFeePerGas: '0x1' }, 'conflicting'],
    [{ maxFeePerGas: '0x2' }, 'conflicting'],
    [{ value: Number.MAX_SAFE_INTEGER + 2 }, 'inexact'],
    [{ accessList: 'not-an-access-list' }, 'access list'],
    [{ nonce: '0x20000000000000' }, 'out-of-range'],
  ] as const)('rejects invalid transaction terms %#', (terms, message) => {
    expect(() => parse(terms as Record<string, unknown>)).toThrow(message)
  })

  it('rejects unexpected transaction fields and oversized call data', () => {
    expect(() => parse({ gasPrice: '0x1', authorizationList: [] })).toThrow('unsupported transaction fields')
    expect(() => parse({ data: `0x${'ab'.repeat(131_073)}` })).toThrow('oversized')
  })

  it('prepares a chain-checked review with an estimated fee and sufficient balance', async () => {
    const rpc = fixtureRpc()
    const review = await prepareWalletConnectEvmReview(rpc, 'ethereum', parse({ value: '0x10' }))
    expect(review.chainId).toBe(1n)
    expect(review.nonce).toBe(5n)
    expect(review.gasLimit).toBe(25_200n)
    expect(review.maximumDebit).toBe(review.value + review.gasLimit * maxEvmFeePerGas(review.fee))
    expect(review.requestDigest).toMatch(/^0x[\da-f]{64}$/)
  })

  it('formats Arc native value and fees in eighteen-decimal USDC units', async () => {
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse())
    const review = {
      ...prepared,
      network: 'arc' as const,
      value: 1_000_000_000_000_000_000n,
      estimatedFee: 50_404_000_000_000_000n,
      maximumDebit: 1_050_404_000_000_000_000n,
      fee: { type: 2 as const, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n },
    }

    expect(walletConnectTransactionSummary(review)).toMatchObject({
      nativeSymbol: 'USDC', nativeValue: '1.0', maximumNetworkFee: '0.050404', maximumDebit: '1.050404',
    })
  })

  it('snapshots transaction fields and nested access lists before asynchronous preparation', async () => {
    const slot = `0x${'ab'.repeat(32)}`
    const original = { value: '0x10', type: '0x2', accessList: [[recipient, [slot]]] }
    const request = parse(original)
    const pending = prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', request)
    Object.assign(request, { to: '0x2222222222222222222222222222222222222222', value: 999n, data: '0x1234' })
    const list = request.accessList as Array<{ address: string; storageKeys: string[] }>
    list[0].storageKeys[0] = `0x${'cd'.repeat(32)}`
    const review = await pending
    expect(review).toMatchObject({ to: recipient, value: 16n, data: '0x' })
    expect(review.transaction.accessList).toEqual([{ address: recipient, storageKeys: [slot] }])
    expect(walletConnectEvmReviewMatchesRequest(review, 'ethereum', parse(original))).toBe(true)
    expect(walletConnectEvmReviewMatchesRequest(review, 'ethereum', request)).toBe(false)
    expect(Object.isFrozen(request)).toBe(false)
  })

  it('keeps the reviewed envelope and nested fees immutable through signing', async () => {
    const wallet = Wallet.createRandom()
    const slot = `0x${'ab'.repeat(32)}`
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({
      value: '0x10', type: '0x2', accessList: [[recipient, [slot]]],
    }, wallet.address))
    const list = review.transaction.accessList as Array<{ address: string; storageKeys: string[] }>
    expect(Reflect.set(review, 'value', 999n)).toBe(false)
    expect(Reflect.set(review.transaction, 'to', wallet.address)).toBe(false)
    expect(Reflect.set(review.fee, 'maxFeePerGas', 999n)).toBe(false)
    expect(Reflect.set(list[0], 'address', wallet.address)).toBe(false)
    expect(Reflect.set(list[0].storageKeys, '0', `0x${'cd'.repeat(32)}`)).toBe(false)
    const wire = await wallet.signTransaction(review.transaction)
    expect(verifyWalletConnectEvmSignature(review, wire)).toMatch(/^0x[\da-f]{64}$/)
  })

  it.each([
    { to: '0x2222222222222222222222222222222222222222' }, { value: '0x11' },
    { data: '0x12345678' }, { nonce: '0x5' }, { gas: '0x6270' },
    { gasPrice: '0x1' }, { type: '0x2' },
    { accessList: [[recipient, [`0x${'ab'.repeat(32)}`]]] },
  ])('does not reuse a review after app terms change: %j', async changes => {
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ value: '0x10' }))
    expect(walletConnectEvmReviewMatchesRequest(review, 'ethereum', parse({ value: '0x10', ...changes }))).toBe(false)
  })

  it('binds the review to its account and network', async () => {
    const request = parse()
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', request)
    expect(walletConnectEvmReviewMatchesRequest(review, 'base', request)).toBe(false)
    expect(walletConnectEvmReviewMatchesRequest(review, 'ethereum', parse({}, recipient))).toBe(false)
  })

  it('checks the current WalletKit request, session expiry and account permissions', async () => {
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse())
    const state = {
      session: { expiry: 200, namespaces: { eip155: { accounts: [`${chain}:${review.from}`], methods: ['eth_sendTransaction'] } } },
      request: { params: { chainId: chain, request: { method: 'eth_sendTransaction', params: [{ from: review.from, to: recipient }], expiryTimestamp: 150 } } },
    }
    expect(() => assertWalletConnectEvmRequestActive(review, state, 100)).not.toThrow()
    expect(() => assertWalletConnectEvmRequestActive(review, { ...state, request: undefined }, 100)).toThrow('ended')
    expect(() => assertWalletConnectEvmRequestActive(review, { ...state, session: undefined }, 100)).toThrow('ended')
    expect(() => assertWalletConnectEvmRequestActive(review, state, 150)).toThrow('expired')
    expect(() => assertWalletConnectEvmRequestActive(review, state, 200)).toThrow('ended')
    state.request.params.request.params[0].to = '0x2222222222222222222222222222222222222222'
    expect(() => assertWalletConnectEvmRequestActive(review, state, 100)).toThrow('changed')
    state.request.params.request.params[0].to = recipient
    state.session.namespaces.eip155.methods = []
    expect(() => assertWalletConnectEvmRequestActive(review, state, 100)).toThrow('no longer approved')
    state.session.namespaces.eip155.methods = ['eth_sendTransaction']
    state.session.namespaces.eip155.accounts = [`${chain}:${recipient}`]
    expect(() => assertWalletConnectEvmRequestActive(review, state, 100)).toThrow('no longer approved')
  })

  it.each([2, 3])('stops signing or broadcast when the live request ends at boundary %i', async boundary => {
    const wallet = Wallet.createRandom()
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({}, wallet.address))
    const rpc = fixtureRpc()
    const sign = vi.spyOn(vault, 'signNativeEvmTransaction').mockImplementation(async () => wallet.signTransaction(review.transaction))
    const broadcast = vi.spyOn(rpc, 'broadcastEvmRawTransaction')
    const guard = vi.fn().mockImplementation(() => {
      if (guard.mock.calls.length === boundary) throw new Error('Request ended')
    })
    const storage = new MemoryStorage()
    await expect(submitWalletConnectEvmTransaction({
      rpc, review, wallet: { id: 'fixture', createdAt: 0, solanaAddress: '', evmAddress: wallet.address, salt: '', iv: '', ciphertext: '', format: 1 },
      topic: 'topic', requestId: 1, storage, assertRequestLive: guard,
    })).rejects.toThrow('Request ended')
    expect(sign).toHaveBeenCalledTimes(boundary === 2 ? 0 : 1)
    expect(broadcast).not.toHaveBeenCalled()
    expect(findWalletConnectTransactionJournal(storage, 'topic', 1, review.requestDigest, 'fixture')).toBeUndefined()
  })

  it('submits the reviewed signature once and recovers its reference after a lost response', async () => {
    const wallet = Wallet.createRandom()
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({}, wallet.address))
    const rpc = fixtureRpc()
    const sign = vi.spyOn(vault, 'signNativeEvmTransaction').mockImplementation(async () => wallet.signTransaction(review.transaction))
    const broadcast = vi.spyOn(rpc, 'broadcastEvmRawTransaction').mockRejectedValue(new Error('Response lost'))
    const options = {
      rpc, review, wallet: { id: 'fixture', createdAt: 0, solanaAddress: '', evmAddress: wallet.address, salt: '', iv: '', ciphertext: '', format: 1 as const },
      topic: 'topic', requestId: 1, storage: new MemoryStorage(), assertRequestLive: () => {},
    }
    const first = await submitWalletConnectEvmTransaction(options)
    const retry = await submitWalletConnectEvmTransaction(options)
    expect(first).toMatchObject({ status: 'unknown', reused: false })
    expect(retry).toEqual({ ...first, reused: true })
    expect(sign).toHaveBeenCalledTimes(1)
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(verifyWalletConnectEvmSignature(review, broadcast.mock.calls[0][1])).toBe(first.transactionHash)
  })

  it('renders decoded token recipient and exact amount separately from native fees', async () => {
    const token = '0x3333333333333333333333333333333333333333'
    const data = `0xa9059cbb${'0'.repeat(24)}${recipient.slice(2)}${1234567n.toString(16).padStart(64, '0')}`
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ to: token, data }))
    const review = await enrichWalletConnectEvmReview(fixtureRpc(undefined, { eth_call: `0x${'6'.padStart(64, '0')}` }), prepared)
    const html = renderToStaticMarkup(createElement(WalletConnectEvmReviewDetails, { review, networkLabel: 'Ethereum' }))
    expect(html).toContain(`Token recipient: <bdi>${recipient}</bdi>`)
    expect(html).toContain(`Token contract: <bdi>${token}</bdi>`)
    expect(html).toContain('1.234567 token units')
    expect(html).toContain('Maximum native debit:')
    expect(html).not.toContain('Total that may leave this wallet')
    expect(html).not.toContain('type="checkbox"')
  })

  it.each([0n, (1n << 256n) - 1n])('renders revoked and unlimited allowances precisely: %s', async amount => {
    const data = `0x095ea7b3${'0'.repeat(24)}${recipient.slice(2)}${amount.toString(16).padStart(64, '0')}`
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ data }))
    const review = await enrichWalletConnectEvmReview(fixtureRpc(undefined, {
      eth_call: (call: { data: string }) => `0x${(call.data === '0x313ce567' ? '6' : '0').padStart(64, '0')}`,
    }), prepared)
    const html = renderToStaticMarkup(createElement(WalletConnectEvmReviewDetails, { review, networkLabel: 'Ethereum' }))
    expect(html).toContain(`Spender: <bdi>${recipient}</bdi>`)
    expect(html).toContain(amount === 0n ? '0 token units' : 'Unlimited')
    expect(html).toContain(amount.toString())
  })

  it.each(['approve', 'transferFrom'])('shows ERC-721 %s token IDs without an ERC-20 allowance or amount', async method => {
    const id = ((1n << 256n) - 1n).toString()
    const addressWord = `${'0'.repeat(24)}${recipient.slice(2)}`
    const data = method === 'approve' ? `0x095ea7b3${addressWord}${'f'.repeat(64)}`
      : `0x23b872dd${addressWord}${addressWord}${'f'.repeat(64)}`
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ data }))
    const review = await enrichWalletConnectEvmReview(fixtureRpc(undefined, {
      eth_call: (call: { data: string; gas?: string }) => {
        if (call.data === '0x313ce567') return `0x${'6'.padStart(64, '0')}` // incidental decimals must not override ERC-721
        expect(call.gas).toBe('0x7530')
        return `0x${(call.data.slice(10, 18) === 'ffffffff' ? '0' : '1').padStart(64, '0')}`
      },
    }), prepared)
    expect(review.tokenKind).toBe('erc721')
    const html = renderToStaticMarkup(createElement(WalletConnectEvmReviewDetails, { review, networkLabel: 'Ethereum' }))
    expect(html).toContain(`ERC-721 call: ${method}`)
    expect(html).toContain(`Token ID: ${id}`)
    expect(html).not.toContain('Spending allowance')
    expect(html).not.toContain('Unlimited')
    expect(html).not.toContain('Token amount')
  })

  it('does not infer an NFT interface from a fallback that returns true to every call', async () => {
    const data = `0x095ea7b3${'0'.repeat(24)}${recipient.slice(2)}${'f'.repeat(64)}`
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ data }))
    const review = await enrichWalletConnectEvmReview(fixtureRpc(undefined, { eth_call: `0x${'1'.padStart(64, '0')}` }), prepared)
    expect(review.tokenKind).toBe('unknown')
  })

  it('keeps transfer(address,uint256) as a fungible call even on a contract with NFT interfaces', async () => {
    const data = `0xa9059cbb${'0'.repeat(24)}${recipient.slice(2)}${1234567n.toString(16).padStart(64, '0')}`
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ data }))
    const readMetadata = vi.fn((call: { data: string }) => {
      if (call.data === '0x313ce567') return `0x${'6'.padStart(64, '0')}`
      return `0x${(call.data.slice(10, 18) === 'ffffffff' ? '0' : '1').padStart(64, '0')}`
    })
    const review = await enrichWalletConnectEvmReview(fixtureRpc(undefined, { eth_call: readMetadata }), prepared)
    const html = renderToStaticMarkup(createElement(WalletConnectEvmReviewDetails, { review, networkLabel: 'Ethereum' }))
    expect(review.tokenKind).toBe('erc20')
    expect(readMetadata).toHaveBeenCalledTimes(1)
    expect(html).toContain('1.234567 token units')
    expect(html).not.toContain('Token ID:')
  })

  it.each(['0x', '0x02', 'error'])('does not treat failed or malformed NFT probes as evidence of a fungible allowance: %s', async probe => {
    const data = `0x095ea7b3${'0'.repeat(24)}${recipient.slice(2)}${'f'.repeat(64)}`
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ data }))
    const rpc = fixtureRpc(undefined, {
      eth_call: (call: { data: string }) => {
        if (call.data === '0x313ce567') return `0x${'6'.padStart(64, '0')}`
        if (probe === 'error') throw new Error('RPC unavailable')
        return probe
      },
    })
    const review = await enrichWalletConnectEvmReview(rpc, prepared)
    const html = renderToStaticMarkup(createElement(WalletConnectEvmReviewDetails, { review, networkLabel: 'Ethereum' }))
    expect(review.tokenKind).toBe('unknown')
    expect(html).toContain('Raw allowance / token ID:')
    expect(html).not.toContain('Unlimited')
    expect(html).not.toContain('Spending allowance:')
  })

  it('keeps ambiguous approve calls neutral when ERC-165 and decimals are unavailable', async () => {
    const data = `0x095ea7b3${'0'.repeat(24)}${recipient.slice(2)}${'f'.repeat(64)}`
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ data }))
    const review = await enrichWalletConnectEvmReview(fixtureRpc(undefined, { eth_call: '0x' }), prepared)
    const html = renderToStaticMarkup(createElement(WalletConnectEvmReviewDetails, { review, networkLabel: 'Ethereum' }))
    expect(review.tokenKind).toBe('unknown')
    expect(html).toContain('Raw allowance / token ID:')
    expect(html).not.toContain('Unlimited')
    expect(html).not.toContain('ERC-20')
    expect(html).not.toContain('ERC-721')
  })

  it.each([0, 6, 18, 80, 255])('displays exact ERC-20 uint8 decimals %i without float arithmetic', decimals => {
    const one = `1${'0'.repeat(decimals)}`
    expect(walletConnectTokenAmount(one, decimals)).toBe('1 token units')
    expect(walletConnectTokenAmount('1', decimals)).toBe(decimals === 0 ? '1 token units' : `0.${'0'.repeat(decimals - 1)}1 token units`)
  })

  it.each(['0x', '0x06', `0x${256n.toString(16).padStart(64, '0')}`])('retains raw units when optional decimals metadata is invalid: %s', async result => {
    const data = `0xa9059cbb${'0'.repeat(24)}${recipient.slice(2)}${'1'.padStart(64, '0')}`
    const prepared = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ data }))
    const enriched = await enrichWalletConnectEvmReview(fixtureRpc(undefined, { eth_call: result }), prepared)
    expect(enriched.erc20Transfer?.decimals).toBeUndefined()
    expect(walletConnectTokenAmount(enriched.erc20Transfer!.amountBaseUnits)).toBe('1 raw token units (decimals unavailable)')
  })

  it('rejects a supplied gas limit below simulation or above the block limit', async () => {
    const rpc = fixtureRpc()
    await expect(prepareWalletConnectEvmReview(rpc, 'ethereum', parse({ gas: '0x5000' })))
      .rejects.toThrow('below the network estimate')
    await expect(prepareWalletConnectEvmReview(rpc, 'ethereum', parse({ gas: '0x1c9c381' })))
      .rejects.toThrow('exceeds the network block limit')
  })

  it('rejects a balance that cannot cover both value and worst-case network fee', async () => {
    const rpc = fixtureRpc('0x1')
    await expect(prepareWalletConnectEvmReview(rpc, 'ethereum', parse({ value: '0x10' })))
      .rejects.toThrow('does not cover')
  })

  it('rechecks the nonce, balance, simulation, and fee immediately before signing', async () => {
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({ value: '0x10' }))
    await expect(assertWalletConnectReviewCurrent(fixtureRpc(), review)).resolves.toBeUndefined()
    await expect(assertWalletConnectReviewCurrent(fixtureRpc('0x1'), review)).rejects.toThrow('balance changed')
    await expect(assertWalletConnectReviewCurrent(fixtureRpc(undefined, { eth_getTransactionCount: '0x6' }), review))
      .rejects.toThrow('pending transactions changed')
    await expect(assertWalletConnectReviewCurrent(fixtureRpc(undefined, { eth_estimateGas: '0x7000' }), review))
      .rejects.toThrow('estimate changed')
    await expect(assertWalletConnectReviewCurrent(fixtureRpc(undefined, { eth_gasPrice: '0x77359400' }), review))
      .rejects.toThrow('network fee changed')
  })

  it('keeps EIP-1559 fees and the network limit in the review', async () => {
    const rpc = fixtureRpc()
    const request: WalletConnectEvmRequest = parse({ type: '0x2' })
    const review = await prepareWalletConnectEvmReview(rpc, 'ethereum', request)
    expect(review.fee.type).toBe(2)
    if (review.fee.type === 2) expect(review.fee.maxFeePerGas).toBeGreaterThan(0n)
  })

  it('verifies every signed transaction field before returning its hash', async () => {
    const wallet = Wallet.createRandom()
    const request = parse({ value: '0x10' }, wallet.address)
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', request)
    const wire = await wallet.signTransaction(review.transaction)
    expect(verifyWalletConnectEvmSignature(review, wire)).toMatch(/^0x[\da-f]{64}$/)

    const altered = await wallet.signTransaction({ ...review.transaction, value: 17n })
    expect(() => verifyWalletConnectEvmSignature(review, altered)).toThrow('does not match')
  })
})

describe('EIP-1559 fee selection', () => {
  const read = async (method: string) => ({
    eth_getBlockByNumber: { baseFeePerGas: '0x3b9aca00' },
    eth_maxPriorityFeePerGas: '0x59682f00',
    eth_gasPrice: '0x3b9aca00',
  } as Record<string, unknown>)[method]

  it('uses the observed fee quote on Ethereum without Arc’s chain-specific floor', async () => {
    const fee = await reviewEvmFees('ethereum', read, true)
    expect(fee.type).toBe(2)
    if (fee.type === 2) expect(fee.maxFeePerGas).toBe(3_500_000_000n)
  })

  it('retains Arc’s configured fee floor only for Arc', async () => {
    const fee = await reviewEvmFees('arc', read)
    expect(fee.type).toBe(2)
    if (fee.type === 2) expect(fee.maxFeePerGas).toBe(ARC_MIN_MAX_FEE_PER_GAS)
  })
})

describe('WalletConnect transaction submission journal', () => {
  it('returns the original hash for an exact retry and rejects a reused ID with changed terms', async () => {
    const wallet = Wallet.createRandom()
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({}, wallet.address))
    const storage = new MemoryStorage()
    const hash = `0x${'a'.repeat(64)}`
    const first = beginWalletConnectTransactionJournal(storage, 'topic-1', 4, review, hash)
    expect(first.reused).toBe(false)
    expect(findWalletConnectTransactionJournal(storage, 'topic-1', 4, review.requestDigest)?.transactionHash).toBe(hash)
    expect(beginWalletConnectTransactionJournal(storage, 'topic-1', 4, review, `0x${'b'.repeat(64)}`))
      .toMatchObject({ reused: true, record: { transactionHash: hash } })
    expect(() => findWalletConnectTransactionJournal(storage, 'topic-1', 4, `0x${'c'.repeat(64)}`))
      .toThrow('reused a request ID')
  })

  it('keeps an accepted journal entry from regressing to unknown', async () => {
    const wallet = Wallet.createRandom()
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({}, wallet.address))
    const storage = new MemoryStorage()
    beginWalletConnectTransactionJournal(storage, 'topic-2', 5, review, `0x${'d'.repeat(64)}`)
    updateWalletConnectTransactionJournal(storage, 'topic-2', 5, 'accepted')
    updateWalletConnectTransactionJournal(storage, 'topic-2', 5, 'unknown')
    expect(findWalletConnectTransactionJournal(storage, 'topic-2', 5, review.requestDigest)?.status).toBe('accepted')
  })

  it('supports more than one hundred requests and prunes only accepted records for this wallet', async () => {
    const wallet = Wallet.createRandom()
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({}, wallet.address))
    const storage = new MemoryStorage()
    for (let index = 0; index < 120; index++) {
      beginWalletConnectTransactionJournal(storage, `retired-${index}`, index, review, `0x${index.toString(16).padStart(64, '0')}`, 'wallet-a')
      updateWalletConnectTransactionJournal(storage, `retired-${index}`, index, 'accepted', 'wallet-a')
      retireWalletConnectSessionTopic(storage, `retired-${index}`, 'wallet-a')
    }
    beginWalletConnectTransactionJournal(storage, 'active-topic', 121, review, `0x${'e'.repeat(64)}`, 'wallet-a')
    beginWalletConnectTransactionJournal(storage, 'other-wallet-topic', 1, review, `0x${'b'.repeat(64)}`, 'wallet-b')
    expect(pruneWalletConnectTransactionJournal(storage, 'wallet-a')).toBe(120)
    expect(findWalletConnectTransactionJournal(storage, 'active-topic', 121, review.requestDigest, 'wallet-a')?.status).toBe('pending')
    expect(findWalletConnectTransactionJournal(storage, 'retired-0', 0, review.requestDigest, 'wallet-a')).toBeUndefined()
    expect(findWalletConnectTransactionJournal(storage, 'other-wallet-topic', 1, review.requestDigest, 'wallet-b')?.status).toBe('pending')
    expect(beginWalletConnectTransactionJournal(storage, 'active-topic', 122, review, `0x${'f'.repeat(64)}`, 'wallet-a').reused).toBe(false)
  })

  it('keeps pending references during session deletion and consults the legacy journal during migration', async () => {
    const wallet = Wallet.createRandom()
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({}, wallet.address))
    const storage = new MemoryStorage()
    beginWalletConnectTransactionJournal(storage, 'in-flight-topic', 7, review, `0x${'7'.repeat(64)}`, 'wallet-a')
    retireWalletConnectSessionTopic(storage, 'in-flight-topic', 'wallet-a')
    expect(pruneWalletConnectTransactionJournal(storage, 'wallet-a')).toBe(0)
    updateWalletConnectTransactionJournal(storage, 'in-flight-topic', 7, 'accepted', 'wallet-a')
    expect(pruneWalletConnectTransactionJournal(storage, 'wallet-a')).toBe(1)

    beginWalletConnectTransactionJournal(storage, 'legacy-topic', 8, review, `0x${'8'.repeat(64)}`)
    expect(findWalletConnectTransactionJournal(storage, 'legacy-topic', 8, review.requestDigest, 'wallet-a')?.transactionHash)
      .toBe(`0x${'8'.repeat(64)}`)
    expect(pruneWalletConnectTransactionJournal(storage, 'wallet-a')).toBe(0)
    expect(findWalletConnectTransactionJournal(storage, 'legacy-topic', 8, review.requestDigest)?.status).toBe('pending')
  })

  it('reclaims unresolved records when their WalletConnect session is retired', async () => {
    const wallet = Wallet.createRandom()
    const review = await prepareWalletConnectEvmReview(fixtureRpc(), 'ethereum', parse({}, wallet.address))
    const storage = new MemoryStorage()
    const key = 'pdao-walletconnect-transaction-journal-v2:wallet-a'
    const now = Date.now()
    const row = (topic: string, requestId: string, status: 'pending' | 'accepted' | 'unknown', createdAt: number) => ({
      topic, requestId, requestDigest: review.requestDigest, transactionHash: `0x${requestId.padStart(64, '0')}`,
      chain, from: wallet.address, value: '0', dataHash: `0x${'a'.repeat(64)}`, createdAt, status,
    })
    const records = [
      row('retired-unknown', '1', 'unknown', now - 10 * 60 * 1000),
      row('retired-stale-pending', '2', 'pending', now - 10 * 60 * 1000),
      row('retired-recent-pending', '3', 'pending', now),
      row('active-unknown', '4', 'unknown', now - 10 * 60 * 1000),
    ]
    storage.setItem(key, JSON.stringify({ version: 1, records }))
    for (const topic of ['retired-unknown', 'retired-stale-pending', 'retired-recent-pending']) {
      retireWalletConnectSessionTopic(storage, topic, 'wallet-a')
    }

    expect(pruneWalletConnectTransactionJournal(storage, 'wallet-a')).toBe(2)
    expect(findWalletConnectTransactionJournal(storage, 'retired-recent-pending', 3, review.requestDigest, 'wallet-a')?.status).toBe('pending')
    expect(findWalletConnectTransactionJournal(storage, 'active-unknown', 4, review.requestDigest, 'wallet-a')?.status).toBe('unknown')
    expect(isWalletConnectSessionTopicRetired(storage, 'retired-recent-pending', 'wallet-a')).toBe(true)

    expect(pruneWalletConnectTransactionJournal(storage, 'wallet-a')).toBe(0)
    const remaining = JSON.parse(storage.getItem(key) ?? '{}') as { records: Array<Record<string, unknown>> }
    expect(remaining.records).toHaveLength(2)
    expect(remaining.records[0].status).toBe('pending')

    remaining.records[0].createdAt = now - 10 * 60 * 1000
    storage.setItem(key, JSON.stringify({ version: 1, records: remaining.records }))
    expect(pruneWalletConnectTransactionJournal(storage, 'wallet-a')).toBe(1)
    expect(beginWalletConnectTransactionJournal(storage, 'new-topic', 5, review, `0x${'5'.repeat(64)}`, 'wallet-a').reused).toBe(false)
    expect(findWalletConnectTransactionJournal(storage, 'active-unknown', 4, review.requestDigest, 'wallet-a')?.status).toBe('unknown')
    retireWalletConnectSessionTopic(storage, 'active-unknown', 'wallet-a')
    expect(pruneWalletConnectTransactionJournal(storage, 'wallet-a')).toBe(1)
  })

  it('frees a full journal after all recorded sessions are disconnected', () => {
    const storage = new MemoryStorage()
    const key = 'pdao-walletconnect-transaction-journal-v2:wallet-a'
    const records = Array.from({ length: 500 }, (_, index) => ({
      topic: `retired-${index}`, requestId: String(index), requestDigest: `0x${'a'.repeat(64)}`,
      transactionHash: `0x${index.toString(16).padStart(64, '0')}`, chain, from: '0x0000000000000000000000000000000000000001',
      value: '0', dataHash: `0x${'b'.repeat(64)}`, createdAt: Date.now(), status: 'unknown',
    }))
    storage.setItem(key, JSON.stringify({ version: 1, records }))
    for (const row of records) retireWalletConnectSessionTopic(storage, row.topic, 'wallet-a')
    expect(pruneWalletConnectTransactionJournal(storage, 'wallet-a')).toBe(500)
    expect(JSON.parse(storage.getItem(key) ?? '{}').records).toHaveLength(0)
  })
})
