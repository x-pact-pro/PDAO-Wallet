import { describe, expect, it } from 'vitest'
import bs58 from 'bs58'
import { Keypair, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from '@solana/web3.js'
import {
  assertWalletConnectSolanaRequestActive, findWalletConnectSolanaJournal, parseWalletConnectSolanaMessage, parseWalletConnectSolanaSendOptions,
  parseWalletConnectSolanaSendRequest, parseWalletConnectSolanaTransaction, previewWalletConnectSolanaMessage,
  retireWalletConnectSolanaSession, submitWalletConnectSolanaTransaction, verifyWalletConnectSolanaSignedTransaction,
  walletConnectSolanaLockName, walletConnectSolanaReviewKey, walletConnectSolanaTransactionSignature,
} from './walletConnectSolana'

describe('WalletConnect Solana live approval binding', () => {
  const account = SystemProgram.programId.toBase58()
  const chain = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
  function fixture() {
    const request = { topic: 'reviewed-topic', id: 7, params: { chainId: chain,
      request: { method: 'solana_signTransaction', params: { transaction: 'reviewed-wire', pubkey: account }, expiryTimestamp: 2000 } } }
    const session = { expiry: 2000, namespaces: { solana: { accounts: [`${chain}:${account}`], methods: ['solana_signTransaction'] } } }
    const key = walletConnectSolanaReviewKey({ topic: request.topic, requestId: request.id, chain,
      method: request.params.request.method, account, params: request.params.request.params })
    return { key, state: { session, request } as Parameters<typeof assertWalletConnectSolanaRequestActive>[2] }
  }

  it('accepts the current request in generic and chain-qualified namespaces', () => {
    const { key, state } = fixture()
    expect(() => assertWalletConnectSolanaRequestActive(key, account, state, 1000)).not.toThrow()
    state.session!.namespaces = { [chain]: state.session!.namespaces.solana }
    expect(() => assertWalletConnectSolanaRequestActive(key, account, state, 1000)).not.toThrow()
  })

  it.each(['deleted session', 'expired session', 'deleted request', 'expired request', 'removed account', 'removed method', 'changed transaction', 'changed chain', 'changed id', 'changed topic'])('rejects %s at the signing boundary', kind => {
    const { key, state } = fixture()
    if (kind === 'deleted session') state.session = undefined
    if (kind === 'expired session') state.session!.expiry = 999
    if (kind === 'deleted request') state.request = undefined
    if (kind === 'expired request') state.request!.params.request.expiryTimestamp = 999
    if (kind === 'removed account') state.session!.namespaces.solana.accounts = []
    if (kind === 'removed method') state.session!.namespaces.solana.methods = []
    if (kind === 'changed transaction') state.request!.params.request.params = { transaction: 'replacement-wire', pubkey: account }
    if (kind === 'changed chain') state.request!.params.chainId = 'solana:devnet'
    if (kind === 'changed id') state.request!.id = 8
    if (kind === 'changed topic') state.request!.topic = 'different-topic'
    expect(() => assertWalletConnectSolanaRequestActive(key, account, state, 1000)).toThrow()
  })
})

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
  }
}

async function signedLegacyTransfer() {
  const wallet = await Keypair.generate()
  const transaction = new Transaction({
    feePayer: wallet.publicKey,
    recentBlockhash: SystemProgram.programId.toBase58() as unknown as NonNullable<Transaction['recentBlockhash']>,
  }).add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: (await Keypair.generate()).publicKey, lamports: 1 }))
  const unsigned = Buffer.from(await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64')
  await transaction.partialSign(wallet)
  const signed = Buffer.from(await transaction.serialize({ requireAllSignatures: true, verifySignatures: true })).toString('base64')
  return { wallet, unsigned, signed }
}

describe('WalletConnect Solana request decoding', () => {
  it('decodes a canonical Base58 message and binds it to the requested account', async () => {
    const wallet = await Keypair.generate()
    const encoded = bs58.encode(new TextEncoder().encode('Approve this login'))
    const parsed = parseWalletConnectSolanaMessage({ message: encoded, pubkey: wallet.publicKey.toBase58() }, wallet.publicKey.toBase58())

    expect(new TextDecoder().decode(parsed.message)).toBe('Approve this login')
    expect(previewWalletConnectSolanaMessage(parsed.message)).toEqual({ text: 'Approve this login', readable: true })
    const otherWallet = await Keypair.generate()
    expect(() => parseWalletConnectSolanaMessage({ message: encoded, pubkey: otherWallet.publicKey.toBase58() }, wallet.publicKey.toBase58()))
      .toThrow('different PDAO account')
  })

  it('keeps hidden formatting out of the readable preview and preserves combining marks', () => {
    expect(previewWalletConnectSolanaMessage(new TextEncoder().encode('\ufeffAccept')).readable).toBe(false)
    expect(previewWalletConnectSolanaMessage(new TextEncoder().encode('Accept\u202e123')).readable).toBe(false)
    expect(previewWalletConnectSolanaMessage(new TextEncoder().encode('مَرْحَبًا'))).toEqual({ text: 'مَرْحَبًا', readable: true })
  })

  it('rejects malformed, non-canonical, and oversized message encodings', async () => {
    const wallet = (await Keypair.generate()).publicKey.toBase58()
    expect(() => parseWalletConnectSolanaMessage({ message: '0OIl', pubkey: wallet }, wallet)).toThrow('invalid Solana message')
    expect(() => parseWalletConnectSolanaMessage({ message: bs58.encode(new Uint8Array(16_385)), pubkey: wallet }, wallet))
      .toThrow('too large to review safely')
    expect(() => parseWalletConnectSolanaMessage({ message: '1', pubkey: 'short' }, wallet)).toThrow('invalid Solana account')
  })

  it('rejects transaction messages from the message-signing route', async () => {
    const wallet = await Keypair.generate()
    const recipient = (await Keypair.generate()).publicKey
    const blockhash = SystemProgram.programId.toBase58() as unknown as NonNullable<Transaction['recentBlockhash']>
    const instruction = SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: recipient, lamports: 1 })
    const legacy = new Transaction({ feePayer: wallet.publicKey, recentBlockhash: blockhash }).add(instruction)
    const v0 = new TransactionMessage({ payerKey: wallet.publicKey, recentBlockhash: blockhash, instructions: [instruction] }).compileToV0Message()
    const v1 = await import('@solana/web3.js').then(({ MessageV1 }) => MessageV1.compile({
      payerKey: wallet.publicKey, recentBlockhash: blockhash, instructions: [instruction],
    }))
    for (const message of [legacy.compileMessage().serialize(), v0.serialize(), v1.serialize()]) {
      const encoded = bs58.encode(message)
      expect(() => parseWalletConnectSolanaMessage({ message: encoded, pubkey: wallet.publicKey.toBase58() }, wallet.publicKey.toBase58()))
      .toThrow('transaction message')
    }
  })

  it('accepts a canonical bounded Base64 transaction and checks an optional account', async () => {
    const wallet = await Keypair.generate()
    const recipient = await Keypair.generate()
    const transaction = new Transaction().add(SystemProgram.transfer({
      fromPubkey: wallet.publicKey,
      toPubkey: recipient.publicKey,
      lamports: 1,
    }))
    transaction.feePayer = wallet.publicKey
    transaction.recentBlockhash = SystemProgram.programId.toBase58() as unknown as NonNullable<Transaction['recentBlockhash']>
    const encoded = Buffer.from(await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64')

    expect(parseWalletConnectSolanaTransaction({ transaction: encoded, pubkey: wallet.publicKey.toBase58() }, wallet.publicKey.toBase58())).toBe(encoded)
    expect(() => parseWalletConnectSolanaTransaction({ transaction: `${encoded}!` }, wallet.publicKey.toBase58())).toThrow('invalid Solana transaction')
    const otherWallet = await Keypair.generate()
    expect(() => parseWalletConnectSolanaTransaction({ transaction: encoded, pubkey: otherWallet.publicKey.toBase58() }, wallet.publicKey.toBase58()))
      .toThrow('different PDAO account')
  })

  it('extracts the selected wallet signature from legacy and v0 signed wire transactions', async () => {
    const wallet = await Keypair.generate()
    const recipient = (await Keypair.generate()).publicKey
    const blockhash = SystemProgram.programId.toBase58() as unknown as NonNullable<Transaction['recentBlockhash']>
    const instruction = SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: recipient, lamports: 1 })

    const legacy = new Transaction({ feePayer: wallet.publicKey, recentBlockhash: blockhash }).add(instruction)
    await legacy.partialSign(wallet)
    const legacyBase64 = Buffer.from(await legacy.serialize({ requireAllSignatures: false, verifySignatures: true })).toString('base64')
    const legacySignature = walletConnectSolanaTransactionSignature(legacyBase64, wallet.publicKey.toBase58())
    expect(bs58.decode(legacySignature)).toHaveLength(64)
    const unsignedLegacy = new Transaction({ feePayer: wallet.publicKey, recentBlockhash: blockhash }).add(instruction)
    const unsignedLegacyBase64 = Buffer.from(await unsignedLegacy.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64')
    expect(() => walletConnectSolanaTransactionSignature(unsignedLegacyBase64, wallet.publicKey.toBase58())).toThrow('could not verify')

    const message = new TransactionMessage({ payerKey: wallet.publicKey, recentBlockhash: blockhash, instructions: [instruction] }).compileToV0Message()
    const versioned = new VersionedTransaction(message)
    await versioned.sign([wallet])
    const v0Base64 = Buffer.from(await versioned.serialize()).toString('base64')
    const v0Signature = walletConnectSolanaTransactionSignature(v0Base64, wallet.publicKey.toBase58())
    expect(bs58.decode(v0Signature)).toHaveLength(64)
    expect(() => walletConnectSolanaTransactionSignature(v0Base64, recipient.toBase58())).toThrow('could not verify')
  })

  it('validates safe send options and rejects any request to skip transaction checks', () => {
    expect(parseWalletConnectSolanaSendOptions({ preflightCommitment: 'singleGossip', maxRetries: 3 }))
      .toEqual({ skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 })
    expect(parseWalletConnectSolanaSendOptions({ minContextSlot: 12 })).toEqual({
      skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 2, minContextSlot: 12,
    })
    expect(() => parseWalletConnectSolanaSendOptions({ skipPreflight: true })).toThrow('cannot safely approve')
    expect(() => parseWalletConnectSolanaSendOptions({ maxRetries: 11 })).toThrow('invalid transaction retry limit')
    expect(() => parseWalletConnectSolanaSendOptions({ minContextSlot: -1 })).toThrow('invalid transaction network context')
  })

  it('binds the review to the exact app, request, chain, method, wallet, and parameters', () => {
    const base = { topic: 'topic', requestId: 1, chain: 'solana:mainnet', method: 'solana_signAndSendTransaction', account: 'wallet', params: { transaction: 'AA==' } }
    const key = walletConnectSolanaReviewKey(base)
    expect(walletConnectSolanaReviewKey(base)).toBe(key)
    expect(walletConnectSolanaReviewKey({ ...base, requestId: 2 })).not.toBe(key)
    expect(walletConnectSolanaReviewKey({ ...base, params: { transaction: 'AQ==' } })).not.toBe(key)
    expect(walletConnectSolanaLockName('wallet-id')).toBe(walletConnectSolanaLockName('wallet-id'))
    expect(walletConnectSolanaLockName('wallet-id')).not.toContain('wallet-id')
  })

  it('submits one locally signed transaction and replays the recorded signature without signing again', async () => {
    const { wallet, unsigned, signed } = await signedLegacyTransfer()
    const account = wallet.publicKey.toBase58()
    const signature = walletConnectSolanaTransactionSignature(signed, account)
    expect(verifyWalletConnectSolanaSignedTransaction(unsigned, signed, account, true)).toBe(signature)
    const storage = memoryStorage()
    const sends: Uint8Array[] = []
    let preflightCount = 0
    const connection = {
      sendRawTransaction: async (wire: Uint8Array, options: { maxRetries?: bigint }) => {
        sends.push(Uint8Array.from(wire))
        expect(options.maxRetries).toBe(2n)
        return signature
      },
      getSignatureStatuses: async () => ({ value: [null] }),
    } as unknown as import('@solana/web3.js').Connection
    const request = {
      connection, storage, walletScope: 'wallet-1', topic: 'topic-1', requestId: 10,
      chain: 'solana:mainnet', account, transaction: unsigned,
      sendOptions: parseWalletConnectSolanaSendOptions(undefined),
      prepareAndSign: async () => signed,
      beforeBroadcast: async (wire: string) => { preflightCount += 1; expect(wire).toBe(signed) },
      isRetired: () => false,
    }

    const first = await submitWalletConnectSolanaTransaction(request)
    const replay = await submitWalletConnectSolanaTransaction(request)
    expect(first).toEqual({ signature, status: 'accepted', reused: false })
    expect(replay).toEqual({ signature, status: 'accepted', reused: true })
    expect(sends).toHaveLength(1)
    expect(preflightCount).toBe(1)
    expect(findWalletConnectSolanaJournal(storage, 'wallet-1', 'topic-1', 10,
      (await import('./walletConnectSolana')).walletConnectSolanaRequestDigest(request))?.status).toBe('accepted')
  })

  it('retries only identical signed bytes after an ambiguous send and never resends on request replay', async () => {
    const { wallet, unsigned, signed } = await signedLegacyTransfer()
    const account = wallet.publicKey.toBase58()
    const storage = memoryStorage()
    const sends: Uint8Array[] = []
    let statusChecks = 0
    const connection = {
      sendRawTransaction: async (wire: Uint8Array) => { sends.push(Uint8Array.from(wire)); throw new Error('RPC timeout') },
      getSignatureStatuses: async () => ({ value: statusChecks++ === 0 ? [null] : [{ err: null }] }),
    } as unknown as import('@solana/web3.js').Connection
    const request = {
      connection, storage, walletScope: 'wallet-2', topic: 'topic-2', requestId: 'uncertain',
      chain: 'solana:mainnet', account, transaction: unsigned,
      sendOptions: parseWalletConnectSolanaSendOptions(undefined),
      prepareAndSign: async () => signed, isRetired: () => false,
    }
    const first = await submitWalletConnectSolanaTransaction(request)
    const replay = await submitWalletConnectSolanaTransaction(request)
    const replayAgain = await submitWalletConnectSolanaTransaction(request)
    expect(first.status).toBe('accepted')
    expect(replay).toMatchObject({ signature: first.signature, status: 'accepted', reused: true })
    expect(replayAgain).toMatchObject({ signature: first.signature, status: 'accepted', reused: true })
    expect(sends).toHaveLength(2)
    expect(sends[0]).toEqual(sends[1])
    expect(statusChecks).toBe(2)
  })

  it('keeps an in-flight journal row when the app disconnects during broadcast', async () => {
    const { wallet, unsigned, signed } = await signedLegacyTransfer()
    const account = wallet.publicKey.toBase58()
    const storage = memoryStorage()
    let releaseSend!: (signature: string) => void
    let markSendStarted!: () => void
    const sendStarted = new Promise<void>(resolve => { markSendStarted = resolve })
    const delayedSend = new Promise<string>(resolve => { releaseSend = resolve })
    const connection = {
      sendRawTransaction: async () => { markSendStarted(); return delayedSend },
      getSignatureStatuses: async () => ({ value: [null] }),
    } as unknown as import('@solana/web3.js').Connection
    const request = {
      connection, storage, walletScope: 'wallet-4', topic: 'topic-4', requestId: 12,
      chain: 'solana:mainnet', account, transaction: unsigned,
      sendOptions: parseWalletConnectSolanaSendOptions(undefined),
      prepareAndSign: async () => signed, isRetired: () => false,
    }
    const inFlight = submitWalletConnectSolanaTransaction(request)
    await sendStarted
    expect(retireWalletConnectSolanaSession(storage, 'wallet-4', 'topic-4')).toBe(0)
    releaseSend(walletConnectSolanaTransactionSignature(signed, account))
    await expect(inFlight).resolves.toMatchObject({ status: 'accepted', reused: false })
    expect(findWalletConnectSolanaJournal(storage, 'wallet-4', 'topic-4', 12,
      (await import('./walletConnectSolana')).walletConnectSolanaRequestDigest(request))).toBeUndefined()
  })

  it.each(['accepted', 'unknown'])('recovers an %s submission after the review RPC slot advances', async initialStatus => {
    const { wallet, unsigned, signed } = await signedLegacyTransfer()
    const account = wallet.publicKey.toBase58()
    const signature = walletConnectSolanaTransactionSignature(signed, account)
    let signs = 0, sends = 0, recovering = false
    const connection = {
      sendRawTransaction: async (_wire: Uint8Array, options: { minContextSlot: bigint }) => {
        sends += 1
        expect(options.minContextSlot).toBe(100n)
        if (initialStatus === 'unknown') throw new Error('Response lost')
        return signature
      },
      getSignatureStatuses: async () => ({ value: [recovering ? { err: null } : null] }),
    } as unknown as import('@solana/web3.js').Connection
    const request = {
      connection, storage: memoryStorage(), walletScope: 'wallet-slot', topic: 'topic-slot', requestId: 15,
      chain: 'solana:mainnet', account, transaction: unsigned,
      sendOptions: parseWalletConnectSolanaSendOptions({ minContextSlot: 50 }), reviewedContextSlot: 100,
      prepareAndSign: async () => { signs += 1; return signed }, isRetired: () => false,
    }
    const first = await submitWalletConnectSolanaTransaction(request)
    expect(first.status).toBe(initialStatus)
    recovering = true
    const replay = await submitWalletConnectSolanaTransaction({ ...request, reviewedContextSlot: 200 })
    expect(replay).toEqual({ signature, status: 'accepted', reused: true })
    expect(signs).toBe(1)
    expect(sends).toBe(initialStatus === 'unknown' ? 2 : 1)
  })

  it('reports an observed on-chain execution failure without resending the signed transaction', async () => {
    const { wallet, unsigned, signed } = await signedLegacyTransfer()
    const account = wallet.publicKey.toBase58()
    const storage = memoryStorage()
    let sendCount = 0
    const connection = {
      sendRawTransaction: async () => { sendCount += 1; throw new Error('RPC timeout') },
      getSignatureStatuses: async () => ({ value: [{ err: { InstructionError: [0, 'Custom'] } }] }),
    } as unknown as import('@solana/web3.js').Connection
    const request = {
      connection, storage, walletScope: 'wallet-3', topic: 'topic-3', requestId: 11,
      chain: 'solana:mainnet', account, transaction: unsigned,
      sendOptions: parseWalletConnectSolanaSendOptions(undefined),
      prepareAndSign: async () => signed, isRetired: () => false,
    }
    const first = await submitWalletConnectSolanaTransaction(request)
    const replay = await submitWalletConnectSolanaTransaction(request)
    expect(first.status).toBe('failed')
    expect(replay).toMatchObject({ signature: first.signature, status: 'failed', reused: true })
    expect(sendCount).toBe(1)
  })

  it('parses sign-and-submit requests only when options are safe and bounded', async () => {
    const { wallet, unsigned } = await signedLegacyTransfer()
    const account = wallet.publicKey.toBase58()
    expect(parseWalletConnectSolanaSendRequest({ transaction: unsigned, pubkey: account }, account))
      .toMatchObject({ transaction: unsigned, sendOptions: { skipPreflight: false } })
    expect(() => parseWalletConnectSolanaSendRequest({ transaction: unsigned, sendOptions: { skipPreflight: true } }, account))
      .toThrow('cannot safely approve')
  })
})
