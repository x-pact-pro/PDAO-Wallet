import { Wallet } from 'ethers'
import { describe, expect, it } from 'vitest'
import { ARC_MIN_MAX_FEE_PER_GAS, maxEvmFeePerGas, reviewEvmFees } from './evmFees'
import { createNativeRpc } from './nativeSend'
import {
  assertWalletConnectReviewCurrent,
  beginWalletConnectTransactionJournal,
  findWalletConnectTransactionJournal,
  isWalletConnectSessionTopicRetired,
  parseWalletConnectEvmRequest,
  prepareWalletConnectEvmReview,
  pruneWalletConnectTransactionJournal,
  retireWalletConnectSessionTopic,
  updateWalletConnectTransactionJournal,
  verifyWalletConnectEvmSignature,
  walletConnectNetwork,
  type WalletConnectEvmRequest,
  type WalletConnectTxJournalStorage,
} from './walletConnectTransaction'

const recipient = '0x1111111111111111111111111111111111111111'
const chainId = '0x1'
const chain = 'eip155:1'

function parse(params: Record<string, unknown> = {}, expectedFrom = '0x0000000000000000000000000000000000000001') {
  return parseWalletConnectEvmRequest({ method: 'eth_sendTransaction', params: [{ from: expectedFrom, to: recipient, ...params }] }, expectedFrom, chain)
}

function fixtureRpc(balance = '0x3635c9adc5dea00000', overrides: Record<string, unknown> = {}) {
  return createNativeRpc({ solana: [], evm: ['https://fixture.invalid'], evmByNetwork: { ethereum: ['https://fixture.invalid'] } }, async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { method: string }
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
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: result[body.method] }), { status: 200 })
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
