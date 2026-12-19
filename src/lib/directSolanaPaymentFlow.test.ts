import { Buffer } from 'node:buffer'
import bs58 from 'bs58'
import { PublicKey, Transaction } from '@solana/web3.js'
import { ed25519 } from '@noble/curves/ed25519'
import { describe, expect, it } from 'vitest'
import { DirectSolanaWalletApprovalError } from './directSolanaPaymentErrors'
import type { NativeReview, NativeRpc } from './nativeSend'
import { buildDirectSolanaPayment, PDAO_SOLANA_DIRECT_PAYMENT_TREASURY, SOLANA_ASSOCIATED_TOKEN_PROGRAM, SOLANA_SPL_TOKEN_PROGRAM } from './directSolanaPayment'
import { TOKEN_2022_PROGRAM } from './swapMint'
import {
  DIRECT_SOLANA_ASSETS, parseDirectSolanaAmount, prepareDirectSolanaPayment,
  observeDirectSolanaPayment, readDirectSolanaPending, retryDirectSolanaPayment, submitDirectSolanaPayment,
} from './directSolanaPaymentFlow'

const blockhash = 'SysvarRent111111111111111111111111111111111'
const context = (value: unknown) => ({ context: { slot: 123 }, value })
const address = (seed: number) => new PublicKey(ed25519.getPublicKey(new Uint8Array(32).fill(seed))).toBase58()
const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const concat = (...parts: Uint8Array[]) => {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let offset = 0
  for (const part of parts) { result.set(part, offset); offset += part.length }
  return result
}
const u32le = (value: number) => { const bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, value, true); return bytes }
const borshText = (value: string) => { const bytes = new TextEncoder().encode(value); return concat(u32le(bytes.length), bytes) }

function pdaoMintData() {
  const mint = new PublicKey(DIRECT_SOLANA_ASSETS.PDAO.mint).toBytes()
  const metadata = concat(new Uint8Array(32), mint, borshText('PDAO'), borshText('PDAO'), borshText(''), u32le(0))
  const pointer = concat(new Uint8Array(32), mint)
  const data = new Uint8Array(166 + 4 + pointer.length + 4 + metadata.length)
  data[44] = 6
  data[45] = 1
  data[165] = 1
  let offset = 166
  const view = new DataView(data.buffer)
  view.setUint16(offset, 18, true); view.setUint16(offset + 2, pointer.length, true)
  data.set(pointer, offset + 4); offset += 4 + pointer.length
  view.setUint16(offset, 19, true); view.setUint16(offset + 2, metadata.length, true)
  data.set(metadata, offset + 4)
  return data
}

function pdaoTokenAccount(owner: string, amount: bigint) {
  const data = new Uint8Array(170)
  data.set(new PublicKey(DIRECT_SOLANA_ASSETS.PDAO.mint).toBytes(), 0)
  data.set(new PublicKey(owner).toBytes(), 32)
  new DataView(data.buffer).setBigUint64(64, amount, true)
  data[108] = 1
  data[165] = 2
  data[166] = 7 // ImmutableOwner, which the Associated Token program adds to Token-2022 ATAs.
  return { owner: TOKEN_2022_PROGRAM, executable: false, data: [encode(data), 'base64'] }
}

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
    expect(parseDirectSolanaAmount('1.234567', 'PDAO')).toBe(1_234_567n)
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

  it('supports a SOL payment addressed to the paying wallet and checks only its fee plus network cost', async () => {
    const payer = address(113)
    const review = await prepareDirectSolanaPayment(solanaRpc(105_000), { payer, merchant: payer, amount: '0.001', asset: 'SOL' })
    expect(review.transfer.transaction.instructions).toHaveLength(1)
    expect(review.transfer.fee).toBe(100_000n)
    expect(review.networkFeeLamports).toBe(5_000n)
  })

  it('verifies a finalized self-address SOL receipt as fee plus network debit only', async () => {
    const seed = new Uint8Array(32).fill(114), payer = new PublicKey(ed25519.getPublicKey(seed)).toBase58()
    const review = await prepareDirectSolanaPayment(solanaRpc(), { payer, merchant: payer, amount: '0.001', asset: 'SOL' })
    const transaction = review.transfer.transaction
    transaction.signatures = [{ publicKey: new PublicKey(payer), signature: Buffer.from(ed25519.sign(transaction.serializeMessage(), seed)) }]
    const wire = await transaction.serialize({ requireAllSignatures: true, verifySignatures: true })
    const reference = bs58.encode(transaction.signature!)
    const keys = transaction.compileMessage().accountKeys.map(key => key.toBase58())
    const preBalances = keys.map(key => key === payer ? 2_000_000_000 : key === PDAO_SOLANA_DIRECT_PAYMENT_TREASURY ? 4_000_000_000 : 0)
    const postBalances = keys.map(key => key === payer ? 1_999_895_000 : key === PDAO_SOLANA_DIRECT_PAYMENT_TREASURY ? 4_000_100_000 : 0)
    const rpc = mockRpc(method => {
      if (method === 'getSignatureStatuses') return context([{ confirmationStatus: 'confirmed', slot: 123, err: null }])
      if (method === 'getTransaction') return { transaction: [encode(wire), 'base64'], slot: 123,
        meta: { err: null, fee: 5_000, preBalances, postBalances } }
      throw new Error(`Unexpected RPC request: ${method}`)
    })
    const result = await observeDirectSolanaPayment(rpc, {
      id: 'self-sol', payer, merchant: payer, treasury: PDAO_SOLANA_DIRECT_PAYMENT_TREASURY, asset: 'SOL',
      principal: review.transfer.principal.toString(), fee: review.transfer.fee.toString(), total: review.transfer.total.toString(),
      blockhash: review.transfer.blockhash, lastValidBlockHeight: review.lastValidBlockHeight,
      networkFeeLamports: review.networkFeeLamports.toString(), rentLamports: '0', createMerchantAta: false,
      createTreasuryAta: false, messageBase64: review.transfer.messageBase64, reference, acknowledged: true,
    })
    expect(result.status).toBe('confirmed')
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

  it('reviews official PDAO using the constrained Token-2022 mint and immutable-owner ATA layout', async () => {
    const payer = address(124), merchant = address(125), mint = DIRECT_SOLANA_ASSETS.PDAO.mint
    const probe = await buildDirectSolanaPayment({ payer, merchant, principal: 10_000_000n, blockhash,
      asset: { kind: 'spl', mint, decimals: 6, tokenProgram: TOKEN_2022_PROGRAM } })
    const rpc = mockRpc((method, params) => {
      if (method === 'getLatestBlockhash') return context({ blockhash, lastValidBlockHeight: 10_000 })
      if (method === 'getAccountInfo') {
        const key = params[0]
        if (key === mint) return context({ owner: TOKEN_2022_PROGRAM, executable: false, data: [encode(pdaoMintData()), 'base64'] })
        if (key === probe.sourceTokenAccount) return context(pdaoTokenAccount(payer, 20_000_000n))
        if (key === probe.merchantTokenAccount || key === probe.treasuryTokenAccount) return context(null)
      }
      if (method === 'getMinimumBalanceForRentExemption') {
        expect(params[0]).toBe(170)
        return 2_039_280
      }
      if (method === 'getFeeForMessage') return context(5_000)
      if (method === 'getBalance') return context(10_000_000)
      throw new Error(`Unexpected RPC request: ${method}`)
    })
    const review = await prepareDirectSolanaPayment(rpc, { payer, merchant, amount: '10', asset: 'PDAO' })
    expect(review.transfer).toMatchObject({ principal: 10_000_000n, fee: 1_000_000n, total: 11_000_000n })
    expect(review.sourceTokenBalance).toBe(20_000_000n)
    expect(review.rentLamports).toBe(4_078_560n)
    expect(review.transfer.transaction.instructions.map(instruction => instruction.programId.toBase58()))
      .toEqual([SOLANA_ASSOCIATED_TOKEN_PROGRAM, SOLANA_ASSOCIATED_TOKEN_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_2022_PROGRAM])
  })

  it('supports a self-address PDAO payment with only the fee balance and creates only the treasury ATA', async () => {
    const payer = address(128), mint = DIRECT_SOLANA_ASSETS.PDAO.mint
    const probe = await buildDirectSolanaPayment({ payer, merchant: payer, principal: 10_000_000n, blockhash,
      asset: { kind: 'spl', mint, decimals: 6, tokenProgram: TOKEN_2022_PROGRAM } })
    const rpc = mockRpc((method, params) => {
      if (method === 'getLatestBlockhash') return context({ blockhash, lastValidBlockHeight: 10_000 })
      if (method === 'getAccountInfo') {
        const key = params[0]
        if (key === mint) return context({ owner: TOKEN_2022_PROGRAM, executable: false, data: [encode(pdaoMintData()), 'base64'] })
        if (key === probe.sourceTokenAccount) return context(pdaoTokenAccount(payer, 1_000_000n))
        if (key === probe.treasuryTokenAccount) return context(null)
      }
      if (method === 'getMinimumBalanceForRentExemption') return 2_039_280
      if (method === 'getFeeForMessage') return context(5_000)
      if (method === 'getBalance') return context(2_044_280)
      throw new Error(`Unexpected RPC request: ${method}`)
    })
    const review = await prepareDirectSolanaPayment(rpc, { payer, merchant: payer, amount: '10', asset: 'PDAO' })
    expect(review.sourceTokenBalance).toBe(1_000_000n)
    expect(review.transfer.transaction.instructions.map(instruction => instruction.programId.toBase58()))
      .toEqual([SOLANA_ASSOCIATED_TOKEN_PROGRAM, TOKEN_2022_PROGRAM])
    expect(review.transfer.fee).toBe(1_000_000n)
  })

  it('verifies a finalized self-address PDAO receipt as a Token-2022 fee transfer only', async () => {
    const seed = new Uint8Array(32).fill(129), payer = new PublicKey(ed25519.getPublicKey(seed)).toBase58()
    const mint = DIRECT_SOLANA_ASSETS.PDAO.mint
    const transfer = await buildDirectSolanaPayment({ payer, merchant: payer, principal: 10_000_000n, blockhash,
      asset: { kind: 'spl', mint, decimals: 6, tokenProgram: TOKEN_2022_PROGRAM } })
    transfer.transaction.signatures = [{ publicKey: new PublicKey(payer), signature: Buffer.from(ed25519.sign(transfer.transaction.serializeMessage(), seed)) }]
    const wire = await transfer.transaction.serialize({ requireAllSignatures: true, verifySignatures: true })
    const reference = bs58.encode(transfer.transaction.signature!)
    const keys: string[] = transfer.transaction.compileMessage().accountKeys.map(key => key.toBase58() as string)
    const sourceIndex = keys.indexOf(transfer.sourceTokenAccount!)
    const treasuryIndex = keys.indexOf(transfer.treasuryTokenAccount!)
    const tokenBalance = (accountIndex: number, owner: string, amount: string) => ({ accountIndex, owner, mint,
      uiTokenAmount: { amount, decimals: 6, uiAmount: Number(amount) / 1_000_000 } })
    const rpc = mockRpc(method => {
      if (method === 'getSignatureStatuses') return context([{ confirmationStatus: 'confirmed', slot: 124, err: null }])
      if (method === 'getTransaction') return { transaction: [encode(wire), 'base64'], slot: 124,
        meta: { err: null, fee: 5_000, preTokenBalances: [tokenBalance(sourceIndex, payer, '1000000'), tokenBalance(treasuryIndex, transfer.treasury, '0')],
          postTokenBalances: [tokenBalance(sourceIndex, payer, '0'), tokenBalance(treasuryIndex, transfer.treasury, '1000000')] } }
      throw new Error(`Unexpected RPC request: ${method}`)
    })
    const result = await observeDirectSolanaPayment(rpc, {
      id: 'self-pdao', payer, merchant: payer, treasury: transfer.treasury, asset: 'PDAO',
      principal: transfer.principal.toString(), fee: transfer.fee.toString(), total: transfer.total.toString(),
      blockhash: transfer.blockhash, lastValidBlockHeight: 10_000, networkFeeLamports: '5000', rentLamports: '0',
      createMerchantAta: false, createTreasuryAta: false, messageBase64: transfer.messageBase64, reference, acknowledged: true,
    })
    expect(result.status).toBe('confirmed')
  })

  it('rejects the PDAO mint if it is not owned by the supported Token-2022 program', async () => {
    const payer = address(126), merchant = address(127), mint = DIRECT_SOLANA_ASSETS.PDAO.mint
    const rpc = mockRpc((method, params) => {
      if (method === 'getLatestBlockhash') return context({ blockhash, lastValidBlockHeight: 10_000 })
      if (method === 'getAccountInfo' && params[0] === mint) {
        return context({ owner: SOLANA_SPL_TOKEN_PROGRAM, executable: false, data: [encode(pdaoMintData().subarray(0, 82)), 'base64'] })
      }
      throw new Error(`Unexpected RPC request: ${method}`)
    })
    await expect(prepareDirectSolanaPayment(rpc, { payer, merchant, amount: '1', asset: 'PDAO' }))
      .rejects.toThrow('official PDAO mint is not owned by the supported Token-2022 program')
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
