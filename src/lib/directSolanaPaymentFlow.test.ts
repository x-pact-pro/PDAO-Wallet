import { Buffer } from 'node:buffer'
import bs58 from 'bs58'
import { PublicKey, Transaction } from '@solana/web3.js'
import { ed25519 } from '@noble/curves/ed25519'
import { describe, expect, it } from 'vitest'
import { DirectSolanaWalletApprovalError } from './directSolanaPaymentErrors'
import type { NativeReview, NativeRpc } from './nativeSend'
import { buildDirectSolanaPayment, PDAO_SOLANA_DIRECT_PAYMENT_TREASURY, SOLANA_SPL_TOKEN_PROGRAM } from './directSolanaPayment'
import {
  DIRECT_SOLANA_ASSETS, parseDirectSolanaAmount, prepareDirectSolanaPayment,
  readDirectSolanaPending, retryDirectSolanaPayment, submitDirectSolanaPayment,
} from './directSolanaPaymentFlow'

const blockhash = 'SysvarRent111111111111111111111111111111111'
const context = (value: unknown) => ({ context: { slot: 123 }, value })
const address = (seed: number) => new PublicKey(ed25519.getPublicKey(new Uint8Array(32).fill(seed))).toBase58()
const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

function mockRpc(respond: (method: string, params: unknown[]) => unknown, send?: (wire: string) => Promise<string>): NativeRpc {
  return {
    read: async () => { throw new Error('Unexpected generic RPC call.') },
    readSolanaTransfer: async <T>(method: string, params: unknown[], decode: (value: unknown) => T) => decode(respond(method, params)),
    broadcaster: async (_review: NativeReview) => async (wire: string) => {
      if (!send) throw new Error('Unexpected broadcast.')
      return send(wire)
    },
  } as unknown as NativeRpc
}

function solanaRpc(balance = 2_000_000_000) {
  return mockRpc(method => {
    if (method === 'getLatestBlockhash') return context({ blockhash, lastValidBlockHeight: 10_000 })
    if (method === 'getFeeForMessage') return context(5_000)
    if (method === 'getBalance') return context(balance)
    if (method === 'isBlockhashValid') return context(true)
    throw new Error(`Unexpected RPC method: ${method}`)
  })
}

describe('direct Solana merchant payment flow', () => {
  it('parses exact token units and rejects ambiguous or over-precise amounts', () => {
    expect(parseDirectSolanaAmount('12.340001', 'USDC')).toBe(12_340_001n)
    expect(parseDirectSolanaAmount('0.000000001', 'SOL')).toBe(1n)
    expect(() => parseDirectSolanaAmount('01', 'SOL')).toThrow('valid amount')
    expect(() => parseDirectSolanaAmount('0.0000000001', 'SOL')).toThrow('decimal places')
    expect(() => parseDirectSolanaAmount('0', 'USDT')).toThrow('network limit')
  })

  it('reviews native payment fees and checks the complete SOL debit before signing', async () => {
    const payer = address(111), merchant = address(112)
    const review = await prepareDirectSolanaPayment(solanaRpc(), { payer, merchant, amount: '1', asset: 'SOL' })
    expect(review.transfer).toMatchObject({ payer, merchant, treasury: PDAO_SOLANA_DIRECT_PAYMENT_TREASURY, principal: 1_000_000_000n, fee: 100_000_000n, total: 1_100_000_000n })
    expect(review.networkFeeLamports).toBe(5_000n)
    expect(review.lastValidBlockHeight).toBe(10_000)
    await expect(prepareDirectSolanaPayment(solanaRpc(1_100_004_999), { payer, merchant, amount: '1', asset: 'SOL' }))
      .rejects.toThrow('balance does not cover')
  })

  it('checks official USDC accounts and includes rent for each missing recipient ATA', async () => {
    const payer = address(121), merchant = address(122), mint = DIRECT_SOLANA_ASSETS.USDC.mint
    const probe = await buildDirectSolanaPayment({ payer, merchant, principal: 10_000_000n, blockhash, asset: { kind: 'spl', mint, decimals: 6 } })
    const mintData = new Uint8Array(82)
    mintData[44] = 6; mintData[45] = 1
    const sourceData = new Uint8Array(165)
    sourceData.set(new PublicKey(mint).toBytes(), 0)
    sourceData.set(new PublicKey(payer).toBytes(), 32)
    new DataView(sourceData.buffer).setBigUint64(64, 20_000_000n, true)
    sourceData[108] = 1
    const account = (data: Uint8Array) => context({ owner: SOLANA_SPL_TOKEN_PROGRAM, executable: false, data: [encode(data), 'base64'] })
    const rpc = mockRpc((method, params) => {
      if (method === 'getLatestBlockhash') return context({ blockhash, lastValidBlockHeight: 10_000 })
      if (method === 'getAccountInfo') {
        const key = params[0]
        if (key === mint) return account(mintData)
        if (key === probe.sourceTokenAccount) return account(sourceData)
        if (key === probe.merchantTokenAccount || key === probe.treasuryTokenAccount) return context(null)
      }
      if (method === 'getMinimumBalanceForRentExemption') return 2_039_280
      if (method === 'getFeeForMessage') return context(5_000)
      if (method === 'getBalance') return context(10_000_000)
      throw new Error(`Unexpected RPC request: ${method}`)
    })
    const review = await prepareDirectSolanaPayment(rpc, { payer, merchant, amount: '10', asset: 'USDC' })
    expect(review.transfer.fee).toBe(1_000_000n)
    expect(review.sourceTokenBalance).toBe(20_000_000n)
    expect(review.createMerchantAta).toBe(true)
    expect(review.createTreasuryAta).toBe(true)
    expect(review.rentLamports).toBe(4_078_560n)
    expect(review.transfer.transaction.instructions).toHaveLength(4)
  })

  it('allows the PDAO treasury as the USDC merchant and charges rent for its ATA only once', async () => {
    const payer = address(123), merchant = PDAO_SOLANA_DIRECT_PAYMENT_TREASURY, mint = DIRECT_SOLANA_ASSETS.USDC.mint
    const probe = await buildDirectSolanaPayment({ payer, merchant, principal: 10_000_000n, blockhash, asset: { kind: 'spl', mint, decimals: 6 } })
    const mintData = new Uint8Array(82)
    mintData[44] = 6; mintData[45] = 1
    const sourceData = new Uint8Array(165)
    sourceData.set(new PublicKey(mint).toBytes(), 0)
    sourceData.set(new PublicKey(payer).toBytes(), 32)
    new DataView(sourceData.buffer).setBigUint64(64, 20_000_000n, true)
    sourceData[108] = 1
    const account = (data: Uint8Array) => context({ owner: SOLANA_SPL_TOKEN_PROGRAM, executable: false, data: [encode(data), 'base64'] })
    const rpc = mockRpc((method, params) => {
      if (method === 'getLatestBlockhash') return context({ blockhash, lastValidBlockHeight: 10_000 })
      if (method === 'getAccountInfo') {
        const key = params[0]
        if (key === mint) return account(mintData)
        if (key === probe.sourceTokenAccount) return account(sourceData)
        if (key === probe.merchantTokenAccount) return context(null)
      }
      if (method === 'getMinimumBalanceForRentExemption') return 2_039_280
      if (method === 'getFeeForMessage') return context(5_000)
      if (method === 'getBalance') return context(10_000_000)
      throw new Error(`Unexpected RPC request: ${method}`)
    })
    const review = await prepareDirectSolanaPayment(rpc, { payer, merchant, amount: '10', asset: 'USDC' })
    expect(review.transfer).toMatchObject({ merchant, treasury: merchant, principal: 10_000_000n, fee: 1_000_000n, total: 11_000_000n })
    expect(review.createMerchantAta).toBe(true)
    expect(review.createTreasuryAta).toBe(true)
    expect(review.rentLamports).toBe(2_039_280n)
    expect(review.transfer.transaction.instructions).toHaveLength(2)
  })

  it('saves a signed transaction before broadcast and preserves it if RPC acknowledgement fails', async () => {
    const seed = new Uint8Array(32).fill(131)
    const payer = new PublicKey(ed25519.getPublicKey(seed)).toBase58(), merchant = address(132)
    const review = await prepareDirectSolanaPayment(solanaRpc(), { payer, merchant, amount: '0.01', asset: 'SOL' })
    const storage = memoryStorage()
    const rpc = mockRpc(method => method === 'isBlockhashValid' ? context(true) : (() => { throw new Error(`Unexpected RPC request: ${method}`) })(), async wire => {
      const pending = readDirectSolanaPending(storage)
      expect(pending).not.toBeNull()
      expect(pending?.acknowledged).toBe(false)
      const signed = Transaction.from(Buffer.from(wire, 'base64'))
      return bs58.encode(signed.signature!)
    })
    const sign = async (prepared: { transactionBase64: string }) => {
      const transaction = Transaction.from(Buffer.from(prepared.transactionBase64, 'base64'))
      transaction.signatures = [{ publicKey: new PublicKey(payer), signature: Buffer.from(ed25519.sign(transaction.serializeMessage(), seed)) }]
      return transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    }
    const result = await submitDirectSolanaPayment({ rpc, review, storage, assertCurrent: async () => {}, sign, onPending: () => {} })
    expect(result.acknowledged).toBe(true)
    expect(readDirectSolanaPending(storage)?.reference).toBe(result.reference)
    expect(readDirectSolanaPending(storage)?.signedTransactionBase64).toBeTruthy()

    const retryStorage = memoryStorage()
    const failingRpc = mockRpc(method => method === 'isBlockhashValid' ? context(true) : (() => { throw new Error(`Unexpected RPC request: ${method}`) })(), async () => {
      throw new Error('Network response was lost.')
    })
    await expect(submitDirectSolanaPayment({ rpc: failingRpc, review, storage: retryStorage, assertCurrent: async () => {}, sign, onPending: () => {} }))
      .rejects.toThrow('Network response was lost')
    expect(readDirectSolanaPending(retryStorage)).toMatchObject({ acknowledged: false, payer, merchant })
  })

  it('marks wallet approval failures separately and never persists or broadcasts the payment', async () => {
    const seed = new Uint8Array(32).fill(136)
    const payer = new PublicKey(ed25519.getPublicKey(seed)).toBase58(), merchant = address(137)
    const review = await prepareDirectSolanaPayment(solanaRpc(), { payer, merchant, amount: '0.01', asset: 'SOL' })
    const storage = memoryStorage()
    let broadcasted = false
    const rpc = mockRpc(method => method === 'isBlockhashValid' ? context(true) : (() => {
      throw new Error(`Unexpected RPC request: ${method}`)
    })(), async () => { broadcasted = true; return 'unexpected' })
    const sign = async () => { throw new DirectSolanaWalletApprovalError() }

    await expect(submitDirectSolanaPayment({ rpc, review, storage, assertCurrent: async () => {}, sign, onPending: () => {} }))
      .rejects.toBeInstanceOf(DirectSolanaWalletApprovalError)
    expect(readDirectSolanaPending(storage)).toBeNull()
    expect(broadcasted).toBe(false)
  })

  it('preserves local wallet unlock errors instead of relabeling them as declined approvals', async () => {
    const payer = address(138), merchant = address(139)
    const review = await prepareDirectSolanaPayment(solanaRpc(), { payer, merchant, amount: '0.01', asset: 'SOL' })
    const storage = memoryStorage()
    let broadcasted = false
    const rpc = mockRpc(method => method === 'isBlockhashValid' ? context(true) : (() => {
      throw new Error(`Unexpected RPC request: ${method}`)
    })(), async () => { broadcasted = true; return 'unexpected' })

    await expect(submitDirectSolanaPayment({
      rpc, review, storage, assertCurrent: async () => {},
      sign: async () => { throw new Error('The passphrase did not unlock this wallet.') },
      onPending: () => {},
    })).rejects.toThrow('The passphrase did not unlock this wallet.')
    expect(readDirectSolanaPending(storage)).toBeNull()
    expect(broadcasted).toBe(false)
  })

  it('recovers an uncertain send by resending the exact same signed wire transaction', async () => {
    const seed = new Uint8Array(32).fill(141)
    const payer = new PublicKey(ed25519.getPublicKey(seed)).toBase58(), merchant = address(142)
    const review = await prepareDirectSolanaPayment(solanaRpc(), { payer, merchant, amount: '0.02', asset: 'SOL' })
    const storage = memoryStorage()
    let originalWire = ''
    const sign = async (prepared: { transactionBase64: string }) => {
      const transaction = Transaction.from(Buffer.from(prepared.transactionBase64, 'base64'))
      transaction.signatures = [{ publicKey: new PublicKey(payer), signature: Buffer.from(ed25519.sign(transaction.serializeMessage(), seed)) }]
      return transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    }
    const uncertainRpc = mockRpc(method => method === 'isBlockhashValid' ? context(true) : (() => {
      throw new Error(`Unexpected RPC request: ${method}`)
    })(), async wire => {
      originalWire = wire
      throw new Error('Network response was lost.')
    })
    await expect(submitDirectSolanaPayment({ rpc: uncertainRpc, review, storage, assertCurrent: async () => {}, sign, onPending: () => {} }))
      .rejects.toThrow('Network response was lost')
    const pending = readDirectSolanaPending(storage)!
    expect(pending.acknowledged).toBe(false)
    expect(pending.signedTransactionBase64).toBe(originalWire)

    const retryRpc = mockRpc((method) => {
      if (method === 'getSignatureStatuses') return context([null])
      if (method === 'getBlockHeight') return 9_999
      if (method === 'isBlockhashValid') return context(true)
      throw new Error(`Unexpected RPC request: ${method}`)
    }, async wire => {
      expect(wire).toBe(originalWire)
      return pending.reference
    })
    const retried = await retryDirectSolanaPayment({ rpc: retryRpc, storage, pendingInput: pending, onPending: () => {} })
    expect(retried.status).toBe('pending')
    expect(retried.pending.reference).toBe(pending.reference)
    expect(retried.pending.signedTransactionBase64).toBe(originalWire)
    expect(readDirectSolanaPending(storage)?.acknowledged).toBe(true)
  })

  it('never resends an expired transaction or accepts a tampered saved signature', async () => {
    const seed = new Uint8Array(32).fill(151)
    const payer = new PublicKey(ed25519.getPublicKey(seed)).toBase58(), merchant = address(152)
    const review = await prepareDirectSolanaPayment(solanaRpc(), { payer, merchant, amount: '0.03', asset: 'SOL' })
    const storage = memoryStorage()
    const sign = async (prepared: { transactionBase64: string }) => {
      const transaction = Transaction.from(Buffer.from(prepared.transactionBase64, 'base64'))
      transaction.signatures = [{ publicKey: new PublicKey(payer), signature: Buffer.from(ed25519.sign(transaction.serializeMessage(), seed)) }]
      return transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    }
    const rpc = mockRpc(method => method === 'isBlockhashValid' ? context(true) : (() => {
      throw new Error(`Unexpected RPC request: ${method}`)
    })(), async wire => bs58.encode(Transaction.from(Buffer.from(wire, 'base64')).signature!))
    await submitDirectSolanaPayment({ rpc, review, storage, assertCurrent: async () => {}, sign, onPending: () => {} })
    const pending = readDirectSolanaPending(storage)!

    let broadcasts = 0
    const expiredRpc = mockRpc(method => {
      if (method === 'getSignatureStatuses') return context([null])
      if (method === 'getBlockHeight') return 10_001
      if (method === 'isBlockhashValid') return context(false)
      throw new Error(`Unexpected RPC request: ${method}`)
    }, async wire => { broadcasts += 1; return bs58.encode(Transaction.from(Buffer.from(wire, 'base64')).signature!) })
    const result = await retryDirectSolanaPayment({ rpc: expiredRpc, storage, pendingInput: pending, onPending: () => {} })
    expect(result.status).toBe('expired-unverified')
    expect(broadcasts).toBe(0)
    expect(result.pending.signedTransactionBase64).toBeUndefined()
    expect(readDirectSolanaPending(storage)?.signedTransactionBase64).toBeUndefined()

    const saved = JSON.parse(storage.getItem('pdao-direct-solana-payment-pending-v1')!)
    saved.signedTransactionBase64 = Buffer.from('not a signed transaction').toString('base64')
    storage.setItem('pdao-direct-solana-payment-pending-v1', JSON.stringify(saved))
    expect(() => readDirectSolanaPending(storage)).toThrow('saved payment approval')
  })
})
