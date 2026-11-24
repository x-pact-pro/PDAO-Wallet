import { Keypair, PublicKey, TransactionMessage, VersionedTransaction, type VersionedTransactionResponse } from '@solana/web3.js'
import bs58 from 'bs58'
import { describe, expect, it, vi } from 'vitest'
import { executeJupiterSwap, withJupiterExecutionLock } from './jupiterExecution'
import { inspectFinalizedSwap } from './finalizedSwap'
import { readSwapArchive } from './swapReceiptHistory'
import {
  describeJupiterPriceReview, jupiterMessageHash, jupiterReceiptKey, readJupiterChainStatus, readJupiterIntent, readJupiterReceipt, SOL_MINT, USDC_MINT, type JupiterIntent,
} from './jupiterOrder'

async function fixture(lifetime = 33, lastValidBlockHeight = '120') {
  // The deterministic signer and message exist only in this fixture. All RPC and provider I/O is injected.
  const payer = await Keypair.fromSeed(new Uint8Array(32).fill(21))
  const blockhash = new PublicKey(new Uint8Array(32).fill(lifetime)).toBase58() as unknown as NonNullable<ConstructorParameters<typeof TransactionMessage>[0]['recentBlockhash']>
  const transaction = new VersionedTransaction(new TransactionMessage({
    payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [],
  }).compileToV0Message())
  const base64 = (tx: VersionedTransaction) => Buffer.from(tx.serialize()).toString('base64')
  const order: JupiterIntent = {
    transactionBase64: base64(transaction), requestId: 'fixture-order', lastValidBlockHeight,
    payer: payer.publicKey.toBase58(), inputMint: SOL_MINT, outputMint: USDC_MINT, inputAmount: 100n,
    expiresAt: Date.now() + 25_000, quotedOutput: 20n, minimumOutput: 19n, slippageBps: 100,
    platformFeeBps: 0, feeMint: null, maxSignatureFee: 5_000n, maxPriorityFee: 0n,
  }
  const inspection = { messageHash: await jupiterMessageHash(transaction), maxNetworkFee: 5_000n, maxAccountRent: 0n,
    programs: [], writableAccounts: [] }
  await transaction.sign([payer])
  const signedTransaction = base64(transaction)
  const signature = bs58.encode(transaction.signatures[0])
  const contents = new Map<string, string>()
  const storage = {
    getItem: vi.fn((key: string) => contents.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { contents.set(key, value) }),
    removeItem: vi.fn((key: string) => { contents.delete(key) }),
  }
  const receipt = { signature, blockhash, lastValidBlockHeight: order.lastValidBlockHeight, messageHash: inspection.messageHash,
    priceReview: describeJupiterPriceReview(order) }
  const request = vi.fn<typeof fetch>(async () => Response.json({ status: 'Success', code: 0, signature }))
  return {
    order, inspection, signedTransaction, receipt, storage, request,
    connection: {
      getTransaction: vi.fn().mockResolvedValue(null),
      getGenesisHash: vi.fn(async () => new PublicKey('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d').toBase58()),
      getSignatureStatuses: vi.fn(async () => ({ context: { slot: 1n }, value: [null] })),
      getBlockHeight: vi.fn(async () => 115n),
      isBlockhashValid: vi.fn(async (_hash: typeof blockhash) => ({ context: { slot: 1n }, value: true })),
    },
    assertCurrent: vi.fn(), reinspect: vi.fn(async () => inspection),
    sign: vi.fn(async () => signedTransaction), onReceipt: vi.fn(),
    withLock: async <T>(action: () => Promise<T>) => action(),
  }
}

describe('Jupiter keyless execution', () => {
  it('shows exact observed payer changes and network fee from the original finalized transaction', async () => {
    const f = await fixture()
    const transaction = VersionedTransaction.deserialize(Buffer.from(f.signedTransaction, 'base64'))
    const balance = (amount: string) => ({
      accountIndex: 1, owner: f.order.payer, mint: USDC_MINT,
      uiTokenAmount: { amount, decimals: 6, uiAmount: null, uiAmountString: '' },
    })
    const response = {
      slot: 9007199254740993n, transaction: { signatures: [f.receipt.signature], message: transaction.message },
      meta: { fee: 5_000n, err: null, preBalances: [9007199254740993n, 100n], postBalances: [9007199254735992n, 100n],
        preTokenBalances: [balance('9007199254740993')], postTokenBalances: [balance('9007199254741013')] },
    }
    expect(await inspectFinalizedSwap(f.receipt, response)).toMatchObject({ slot: '9007199254740993', payer: f.order.payer,
      successful: true, networkFee: '0.000005', nativeChange: '−0.000005001', tokenChanges: [{ mint: USDC_MINT, amount: '+0.00002' }] })
    response.meta.postTokenBalances[0].owner = ''
    expect((await inspectFinalizedSwap(f.receipt, response)).tokenChanges).toBeNull()
    response.transaction.signatures = [bs58.encode(new Uint8Array(64))]
    await expect(inspectFinalizedSwap(f.receipt, response)).rejects.toThrow()
    await expect(inspectFinalizedSwap({ ...f.receipt, signature: response.transaction.signatures[0] }, response)).rejects.toThrow()
    await expect(inspectFinalizedSwap(f.receipt, null)).rejects.toThrow()
  })
  it('persists the original signature before one keyless POST with the reviewed execution fields', async () => {
    const f = await fixture()
    f.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe('https://api.jup.ag/swap/v2/execute')
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' })
      expect(new Headers(init?.headers).has('x-api-key')).toBe(false)
      expect(JSON.parse(String(init?.body))).toEqual({
        signedTransaction: f.signedTransaction, requestId: f.order.requestId, lastValidBlockHeight: '120',
      })
      expect(readJupiterReceipt(f.storage)).toEqual(f.receipt)
      expect(f.storage.getItem(jupiterReceiptKey)).not.toContain(f.signedTransaction)
      return Response.json({ status: 'Success', code: 0, signature: f.receipt.signature })
    })
    await expect(executeJupiterSwap(f)).resolves.toMatchObject({ state: 'accepted' })
    expect(f.request).toHaveBeenCalledOnce()
    expect(f.sign).toHaveBeenCalledWith({ transactionBase64: f.order.transactionBase64, version: 'v0', requiredSigners: [f.order.payer] })
  })

  it('captures the exact signed price units and preserves old or malformed optional receipt data safely', async () => {
    const f = await fixture()
    expect(f.receipt.priceReview).toEqual({
      inputMint: SOL_MINT, outputMint: USDC_MINT, inputDecimals: 9, outputDecimals: 6,
      inputLabel: 'SOL', outputLabel: 'USDC', inputUnits: '100', expectedOutputUnits: '20', minimumOutputUnits: '19',
    })
    const { priceReview, ...oldReceipt } = f.receipt
    for (const metadata of [undefined, { ...priceReview, minimumOutputUnits: '21' }, { ...priceReview, inputMint: 'bad' }]) {
      f.storage.setItem(jupiterReceiptKey, JSON.stringify({ ...oldReceipt, priceReview: metadata }))
      expect(readJupiterReceipt(f.storage)).toEqual(oldReceipt)
    }
    f.storage.setItem(jupiterReceiptKey, JSON.stringify({ ...f.receipt, messageHash: undefined }))
    expect(readJupiterReceipt(f.storage)?.priceReview).toBeUndefined()
  })

  it('rejects a provider minimum above or below the floor encoded by the quoted output and slippage', async () => {
    const { order } = await fixture()
    const fields = {
      router: 'metis', swapMode: 'ExactIn', taker: order.payer, signatureFeePayer: order.payer,
      inputMint: order.inputMint, outputMint: order.outputMint, inAmount: '100', outAmount: '10000',
      slippageBps: 100, transaction: order.transactionBase64, requestId: order.requestId,
      feeBps: 0, signatureFeeLamports: 5000, prioritizationFeeLamports: 0, lastValidBlockHeight: '120',
    }
    expect(readJupiterIntent({ ...fields, otherAmountThreshold: '9900' }, order, 100).minimumOutput).toBe(9900n)
    for (const otherAmountThreshold of ['9899', '9901']) {
      expect(() => readJupiterIntent({ ...fields, otherAmountThreshold }, order, 100)).toThrow(/minimum output/)
    }
    const strict = { ...fields, slippageBps: 0, otherAmountThreshold: '10000' }
    expect(readJupiterIntent(strict, { ...order, slippageBps: 0 }, 100).minimumOutput).toBe(10000n)
    expect(() => readJupiterIntent({ ...fields, otherAmountThreshold: '9900' }, { ...order, slippageBps: 0 }, 100))
      .toThrow(/different slippage limit/)
  })

  it.each([
    [401, 'failed', /authorization/], [403, 'failed', /authorization/], [429, 'failed', /rate-limited/],
    [400, 'failed', /payload/], [503, 'unknown', /unknown/], [409, 'unknown', /unknown/],
  ])('keeps the receipt after HTTP %i and never resubmits while unresolved', async (status, state, detail) => {
    const f = await fixture()
    f.request.mockResolvedValueOnce(Response.json({ status: 'Failed' }, { status }))
    await expect(executeJupiterSwap(f)).resolves.toMatchObject({ state, detail: expect.stringMatching(detail) })
    const nextReview = { ...f.inspection, messageHash: 'a'.repeat(64) }
    await expect(executeJupiterSwap({ ...f, inspection: nextReview })).rejects.toThrow(/awaiting.*chain check/)
    expect(f.connection.getSignatureStatuses).toHaveBeenLastCalledWith([f.receipt.signature], { searchTransactionHistory: true })
    expect(f.request).toHaveBeenCalledOnce()
    expect(f.sign).toHaveBeenCalledOnce()
    expect(readJupiterReceipt(f.storage)).toEqual(f.receipt)
  })

  it.each(['timeout', 'mismatched signature', 'provider unknown code'])('preserves the original receipt after %s', async failure => {
    const f = await fixture()
    if (failure === 'timeout') f.request.mockRejectedValueOnce(new DOMException('Fixture timeout', 'TimeoutError'))
    else f.request.mockResolvedValueOnce(Response.json(failure === 'mismatched signature'
      ? { status: 'Success', code: 0, signature: 'other' } : { status: 'Failed', code: -1001, signature: f.receipt.signature }))
    await expect(executeJupiterSwap(f)).resolves.toMatchObject({ state: 'unknown' })
    expect(f.request).toHaveBeenCalledOnce()
    expect(readJupiterReceipt(f.storage)).toEqual(f.receipt)
  })

  it.each(['changed inspection', 'wallet denial', 'changed signature', 'expired blockhash', 'expired order block height', 'storage denied', 'corrupt saved receipt'])(
    'refuses submission before provider I/O for %s', async reason => {
      const f = await fixture()
      switch (reason) {
        case 'changed inspection': f.reinspect.mockResolvedValueOnce({ ...f.inspection, maxNetworkFee: 9n }); break
        case 'wallet denial': f.sign.mockRejectedValueOnce(new Error('Wallet declined approval')); break
        case 'changed signature': f.sign.mockResolvedValueOnce(f.order.transactionBase64); break
        case 'expired blockhash': f.connection.isBlockhashValid.mockResolvedValueOnce({ context: { slot: 1n }, value: false }); break
        case 'expired order block height': f.connection.getBlockHeight.mockResolvedValueOnce(121n); break
        case 'storage denied': f.storage.setItem.mockImplementationOnce(() => { throw new Error('No storage') }); break
        case 'corrupt saved receipt': f.storage.setItem(jupiterReceiptKey, '{bad'); break
      }
      await expect(executeJupiterSwap(f)).rejects.toThrow()
      expect(f.request).not.toHaveBeenCalled()
      expect(f.onReceipt).not.toHaveBeenCalled()
    },
  )

  it.each(['wallet approval', 'receipt persistence'])('blocks execution when the review expires during %s', async stage => {
    const f = await fixture()
    const now = vi.spyOn(Date, 'now')
    try {
      if (stage === 'wallet approval') {
        f.sign.mockImplementationOnce(async () => { now.mockReturnValue(f.order.expiresAt); return f.signedTransaction })
      } else {
        const store = f.storage.setItem.getMockImplementation()!
        f.storage.setItem.mockImplementationOnce((key, value) => {
          store(key, value)
          now.mockReturnValue(f.order.expiresAt)
        })
      }
      await expect(executeJupiterSwap(f)).rejects.toThrow(/expired/)
      expect(readJupiterReceipt(f.storage)).toBeNull()
      expect(f.request).not.toHaveBeenCalled()
      expect(f.onReceipt).not.toHaveBeenCalled()
    } finally {
      now.mockRestore()
    }
  })

  it('rejects after account changes during signing and before asking a provider to execute', async () => {
    const f = await fixture()
    let active = true
    f.sign.mockImplementationOnce(async () => { active = false; return f.signedTransaction })
    f.assertCurrent.mockImplementation(() => { if (!active) throw new Error('Wallet changed') })
    await expect(executeJupiterSwap(f)).rejects.toThrow('Wallet changed')
    expect(f.request).not.toHaveBeenCalled()
    expect(readJupiterReceipt(f.storage)).toBeNull()
  })

  it('recognizes an already dispatched message after a new mount before prompting the wallet', async () => {
    const f = await fixture()
    await executeJupiterSwap(f)
    const reloadedSigner = vi.fn(async () => f.signedTransaction)
    await expect(executeJupiterSwap({ ...f, sign: reloadedSigner })).rejects.toThrow(/already recorded/)
    expect(reloadedSigner).not.toHaveBeenCalled()
    expect(f.request).toHaveBeenCalledOnce()
    expect(readJupiterReceipt(f.storage)).toEqual(f.receipt)
  })

  it('reconciles a finalized original by signature when the status index has no entry', async () => {
    const f = await fixture()
    f.connection.getBlockHeight.mockResolvedValue(121n)
    f.connection.isBlockhashValid.mockResolvedValue({ context: { slot: 1n }, value: false })
    const message = VersionedTransaction.deserialize(Buffer.from(f.signedTransaction, 'base64')).message
    const original: VersionedTransactionResponse = { slot: 1n, version: 0,
      transaction: { message, signatures: [f.receipt.signature] },
      meta: { fee: 5000n, err: null, preBalances: [6000n], postBalances: [1000n] } }
    f.connection.getTransaction.mockResolvedValue(original)
    const read = () => readJupiterChainStatus(f.connection, f.receipt)
    expect(await read()).toBe('finalized')
    expect(f.connection.getTransaction).toHaveBeenCalledWith(f.receipt.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 })
    f.connection.getSignatureStatuses.mockRejectedValueOnce(Error('history index unavailable')).mockRejectedValueOnce(Error('history index unavailable'))
    expect(await read()).toBe('finalized')
    original.meta!.err = 'AccountInUse'
    expect(await read()).toBe('failed')
    expect(await readJupiterChainStatus(f.connection, { ...f.receipt, messageHash: '0'.repeat(64) })).toBe('unavailable')
    original.transaction.signatures[0] = bs58.encode(new Uint8Array(64).fill(9))
    expect(await read()).toBe('unavailable')
    f.connection.getTransaction.mockResolvedValueOnce(null).mockRejectedValueOnce(Error('pruned'))
    expect(await read()).toBe('expired')
    expect(await read()).toBe('expired')
    f.connection.getGenesisHash.mockResolvedValueOnce(PublicKey.default.toBase58())
    expect(await read()).toBe('unavailable')
  })

  it('preserves a legacy signature before any prompt and keeps the current receipt if archival storage is full', async () => {
    const old = await fixture(), fresh = await fixture(39)
    const legacy = { signature: old.receipt.signature, blockhash: old.receipt.blockhash, lastValidBlockHeight: '120' }
    old.storage.setItem(jupiterReceiptKey, JSON.stringify(legacy))
    await expect(executeJupiterSwap({ ...old, acknowledgedSignature: legacy.signature })).rejects.toThrow(/already recorded/)
    expect(old.sign).not.toHaveBeenCalled()
    fresh.connection.getBlockHeight.mockResolvedValueOnce(121n)
    fresh.connection.isBlockhashValid.mockResolvedValueOnce({ context: { slot: 1n }, value: false })
    old.storage.setItem.mockImplementationOnce(() => { throw Error('Archival storage full') })
    await expect(executeJupiterSwap({ ...fresh, storage: old.storage, acknowledgedSignature: legacy.signature })).rejects.toThrow(/storage full/)
    expect(readJupiterReceipt(old.storage)).toEqual(legacy)
    expect(fresh.sign).not.toHaveBeenCalled()
    expect(fresh.request).not.toHaveBeenCalled()
  })

  it('requires acknowledgment of the exact original and archives it before a distinct signature', async () => {
    const old = await fixture(38), fresh = await fixture(39, '160')
    await executeJupiterSwap(old)
    fresh.connection.getBlockHeight.mockResolvedValue(121n)
    fresh.connection.isBlockhashValid.mockImplementation(async hash => ({ context: { slot: 1n }, value: hash === fresh.receipt.blockhash }))
    const attempt = (acknowledgedSignature?: string) => executeJupiterSwap({ ...fresh, storage: old.storage, acknowledgedSignature })
    await expect(attempt()).rejects.toThrow(/previous swap/)
    await expect(attempt(fresh.receipt.signature)).rejects.toThrow(/previous swap/)
    expect(fresh.sign).not.toHaveBeenCalled()
    fresh.sign.mockImplementationOnce(async () => {
      expect(readSwapArchive(old.storage, jupiterReceiptKey)).toEqual([old.receipt])
      expect(readJupiterReceipt(old.storage)).toEqual(old.receipt)
      return fresh.signedTransaction
    })
    await expect(attempt(old.receipt.signature)).resolves.toHaveProperty('state', 'accepted')
    expect(readJupiterReceipt(old.storage)).toEqual(fresh.receipt)
    await expect(executeJupiterSwap({ ...old, acknowledgedSignature: old.receipt.signature })).rejects.toThrow(/archived/)
    expect(old.request).toHaveBeenCalledOnce()
    expect(fresh.request).toHaveBeenCalledOnce()
  })

  it('refuses a simultaneous approval across wallet windows', async () => {
    const f = await fixture()
    let held = false
    const lock = { request: async (_name: string, _options: LockOptions, action: (lock: object | null) => Promise<unknown>) => {
      if (held) return action(null)
      held = true
      try { return await action({}) } finally { held = false }
    } }
    vi.stubGlobal('navigator', { locks: lock })
    try {
      const first = executeJupiterSwap({ ...f, withLock: withJupiterExecutionLock })
      await expect(executeJupiterSwap({ ...f, withLock: withJupiterExecutionLock })).rejects.toThrow(/already in progress/)
      await first
      expect(f.request).toHaveBeenCalledOnce()
      expect(f.sign).toHaveBeenCalledOnce()
    } finally { vi.unstubAllGlobals() }
  })
})
