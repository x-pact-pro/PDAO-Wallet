import { describe, expect, it, vi } from 'vitest'
import { AddressLookupTableAccount, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction, type AccountInfo, type Connection } from '@solana/web3.js'
import type { Blockhash } from '@solana/web3.js'
import { inspectSolanaDappTransaction, refreshSolanaDappTransactionReview, resolveSolanaDappTokenTransfers, simulateSolanaDappTransaction, solanaDappLookupTableAddresses, solanaDappReviewMatchesTransaction } from './solanaDappTransaction'

const testBlockhash = 'SysvarRent111111111111111111111111111111111' as unknown as Blockhash

function encode(bytes: Uint8Array) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const tokenProgram = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')

function tokenAccountInfo(mint: PublicKey, owner: PublicKey, state = 1): AccountInfo<Buffer> {
  const data = Buffer.alloc(165)
  Buffer.from(mint.toBytes()).copy(data, 0)
  Buffer.from(owner.toBytes()).copy(data, 32)
  data[108] = state
  return { data, executable: false, lamports: 1n, owner: tokenProgram, rentEpoch: 0n }
}

function tokenMintInfo(decimals: number): AccountInfo<Buffer> {
  const data = Buffer.alloc(82)
  data[44] = decimals
  data[45] = 1
  return { data, executable: false, lamports: 1n, owner: tokenProgram, rentEpoch: 0n }
}

async function transferFixture(checked = true, decimals = 6, amount = 1_250_000n, extended = false) {
  const payer = await Keypair.generate()
  const [source, destination, mint, recipient] = await Promise.all(Array.from({ length: 4 }, async () => (await Keypair.generate()).publicKey))
  const program = extended ? new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb') : tokenProgram
  const data = new Uint8Array(checked ? 10 : 9)
  data[0] = checked ? 12 : 3
  new DataView(data.buffer).setBigUint64(1, amount, true)
  if (checked) data[9] = decimals
  const instruction = new TransactionInstruction({ programId: program,
    keys: [source, ...(checked ? [mint] : []), destination, payer.publicKey].map(pubkey => ({
      pubkey, isSigner: pubkey.equals(payer.publicKey), isWritable: !pubkey.equals(mint),
    })), data })
  const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: testBlockhash }).add(instruction)
  const wire = encode(await transaction.serialize({ requireAllSignatures: false, verifySignatures: false }))
  const infos = new Map([
    [source.toBase58(), tokenAccountInfo(mint, payer.publicKey)],
    [destination.toBase58(), tokenAccountInfo(mint, recipient)],
    [mint.toBase58(), tokenMintInfo(decimals)],
  ])
  if (extended) for (const [address, info] of infos) {
    const data = Buffer.alloc(170)
    info.data.copy(data)
    data[165] = address === mint.toBase58() ? 1 : 2
    infos.set(address, { ...info, owner: program, data })
  }
  const read = vi.fn(async (keys: PublicKey[], _config?: unknown) => ({ context: { slot: 100 }, value: keys.map(key => infos.get(key.toBase58()) ?? null) }))
  const connection = { getMultipleAccountsInfoAndContext: read } as unknown as Pick<Connection, 'getMultipleAccountsInfoAndContext'>
  return { payer, source, destination, mint, recipient, program, instruction, transaction, wire, infos, read, connection,
    review: inspectSolanaDappTransaction(wire, payer.publicKey.toBase58()) }
}

describe('Solana approval metadata and binding boundaries', () => {
  it('discovers an unchecked transfer mint and reloads all accounts in one newer snapshot', async () => {
    const f = await transferFixture(false)
    f.read.mockImplementation(async keys => ({ context: { slot: f.read.mock.calls.length === 1 ? 100 : 101 }, value: keys.map(key => f.infos.get(key.toBase58()) ?? null) }))
    const resolved = await resolveSolanaDappTokenTransfers(f.review, f.connection)
    expect(f.read).toHaveBeenCalledTimes(2)
    expect(f.read.mock.calls[1][0].map(key => key.toBase58())).toEqual(expect.arrayContaining([f.source, f.destination, f.mint].map(key => key.toBase58())))
    expect(f.read.mock.calls[1][1]).toEqual({ commitment: 'confirmed', minContextSlot: 100 })
    expect(resolved.instructions[0].summary).toContain(`Transfer 1.25 tokens · mint ${f.mint} · recipient wallet ${f.recipient}`)
    expect(resolved.tokenAccountsContextSlot).toBe(101)
  })

  it.each([[0, '1250000'], [6, '1.25'], [18, '0.00000000000125'], [255, `0.${'0'.repeat(248)}125`]])('formats uint8 decimals %s without floating point', async (decimals, expected) => {
    const f = await transferFixture(true, decimals as number)
    const resolved = await resolveSolanaDappTokenTransfers(f.review, f.connection)
    expect(resolved.instructions[0].summary).toContain(`Transfer ${expected} tokens`)
  })

  it('freezes every review field and rejects changed transaction bytes or a different signer before RPC', async () => {
    const f = await transferFixture()
    const review = await resolveSolanaDappTokenTransfers(f.review, f.connection)
    expect(() => { review.instructions[0].summary = 'Different recipient' }).toThrow()
    expect(() => review.instructions[0].accounts.push(f.payer.publicKey.toBase58())).toThrow()
    expect(() => review.requiredSigners.push(f.recipient.toBase58())).toThrow()
    expect(() => review.lookupTableAddresses.push(f.mint.toBase58())).toThrow()
    expect(() => { review.transactionBase64 = 'different' }).toThrow()
    f.read.mockClear()
    f.transaction.recentBlockhash = f.mint.toBase58() as unknown as Blockhash
    const changed = encode(await f.transaction.serialize({ requireAllSignatures: false, verifySignatures: false }))
    expect(solanaDappReviewMatchesTransaction(review, f.wire, f.payer.publicKey.toBase58())).toBe(true)
    await expect(refreshSolanaDappTransactionReview(review, changed, f.payer.publicKey.toBase58(), f.connection)).rejects.toThrow('transaction changed')
    await expect(refreshSolanaDappTransactionReview(review, f.wire, f.recipient.toBase58(), f.connection)).rejects.toThrow('transaction changed')
    expect(f.read).not.toHaveBeenCalled()
  })

  it('reports recipient changes and clears previously verified labels when metadata becomes unavailable', async () => {
    const f = await transferFixture()
    const first = await resolveSolanaDappTokenTransfers(f.review, f.connection)
    f.infos.set(f.destination.toBase58(), tokenAccountInfo(f.mint, f.payer.publicKey))
    const changed = await refreshSolanaDappTransactionReview(first, f.wire, f.payer.publicKey.toBase58(), f.connection)
    expect(changed.detailsChanged).toBe(true)
    expect(changed.review.instructions[0].summary).toContain(`recipient wallet ${f.payer.publicKey}`)
    expect(first.instructions[0].summary).toContain(`recipient wallet ${f.recipient}`)
    f.read.mockRejectedValueOnce(new Error('RPC unavailable'))
    const unavailable = await refreshSolanaDappTransactionReview(first, f.wire, f.payer.publicKey.toBase58(), f.connection)
    expect(unavailable.detailsChanged).toBe(true)
    expect(unavailable.review.instructions[0].summary).toContain('1250000 raw units')
    expect(unavailable.review.instructions[0].summary).not.toContain('recipient wallet')
    expect(unavailable.review.instructions[0].requiresAttention).toBe(true)
  })

  it.each(['older slot', 'invalid slot', 'missing response row'])('does not trust a %s RPC snapshot', async kind => {
    const f = await transferFixture()
    const first = await resolveSolanaDappTokenTransfers(f.review, f.connection)
    f.read.mockImplementationOnce(async keys => ({ context: { slot: kind === 'older slot' ? 99 : kind === 'invalid slot' ? NaN : 100 },
      value: keys.slice(kind === 'missing response row' ? 1 : 0).map(key => f.infos.get(key.toBase58()) ?? null) }))
    const result = await refreshSolanaDappTransactionReview(first, f.wire, f.payer.publicKey.toBase58(), f.connection)
    expect(result.detailsChanged).toBe(true)
    expect(result.review.instructions[0].summary).not.toContain('recipient wallet')
  })

  it('reads Token-2022 base fields while retaining its extension notice', async () => {
    const f = await transferFixture(true, 6, 1_250_000n, true)
    const resolved = await resolveSolanaDappTokenTransfers(f.review, f.connection)
    expect(resolved.instructions[0].summary).toContain('Transfer 1.25 tokens')
    expect(resolved.instructions[0].summary).toContain('Token-2022 extensions and transfer fees')
    expect(resolved.instructions[0].requiresAttention).toBe(true)
  })

  it.each(['wrong mint type', 'wrong account type', 'mint padding', 'multisig size', 'invalid option', 'wrong program', 'executable'])('does not decode token metadata with %s', async kind => {
    const f = await transferFixture(true, 6, 1_250_000n, true)
    const mintInfo = f.infos.get(f.mint.toBase58())!
    const destinationInfo = f.infos.get(f.destination.toBase58())!
    if (kind === 'wrong mint type') mintInfo.data[165] = 2
    if (kind === 'wrong account type') destinationInfo.data[165] = 1
    if (kind === 'mint padding') mintInfo.data[82] = 1
    if (kind === 'invalid option') destinationInfo.data[72] = 2
    if (kind === 'wrong program') destinationInfo.owner = SystemProgram.programId
    if (kind === 'executable') destinationInfo.executable = true
    if (kind === 'multisig size') { const data = Buffer.alloc(355); mintInfo.data.copy(data); mintInfo.data = data }
    const resolved = await resolveSolanaDappTokenTransfers(f.review, f.connection)
    expect(resolved.instructions[0].summary).not.toContain('recipient wallet')
    expect(resolved.instructions[0].requiresAttention).toBe(true)
  })

  it('shows later destination owner changes alongside the transfer instead of implying a lasting recipient', async () => {
    const f = await transferFixture()
    const data = new Uint8Array(35); data.set([6, 2, 1]); data.set(f.payer.publicKey.toBytes(), 3)
    f.transaction.add(new TransactionInstruction({ programId: tokenProgram, data,
      keys: [{ pubkey: f.destination, isSigner: false, isWritable: true }, { pubkey: f.recipient, isSigner: true, isWritable: false }] }))
    const wire = encode(await f.transaction.serialize({ requireAllSignatures: false, verifySignatures: false }))
    const review = inspectSolanaDappTransaction(wire, f.payer.publicKey.toBase58())
    const resolved = await resolveSolanaDappTokenTransfers(review, f.connection)
    expect(resolved.instructions[0].summary).toContain(`later instruction changes the recipient owner to ${f.payer.publicKey}`)
    expect(resolved.instructions[0].requiresAttention).toBe(true)
  })

  it.each(['source', 'destination', 'mint'] as const)('does not reuse pre-close %s metadata for a later transfer', async target => {
    const f = await transferFixture()
    const close = new TransactionInstruction({ programId: tokenProgram, data: new Uint8Array([9]),
      keys: [f[target], f.payer.publicKey, f.recipient].map((pubkey, index) => ({ pubkey, isSigner: index === 2, isWritable: index < 2 })),
    })
    const tx = new Transaction({ feePayer: f.payer.publicKey, recentBlockhash: testBlockhash }).add(close)
    if (target === 'destination') {
      const data = new Uint8Array(33); data[0] = 18; data.set(f.payer.publicKey.toBytes(), 1)
      tx.add(new TransactionInstruction({ programId: tokenProgram, data,
        keys: [f.destination, f.mint].map((pubkey, index) => ({ pubkey, isSigner: false, isWritable: index === 0 })),
      }))
    }
    tx.add(f.instruction)
    const wire = encode(await tx.serialize({ requireAllSignatures: false, verifySignatures: false }))
    const review = inspectSolanaDappTransaction(wire, f.payer.publicKey.toBase58())
    const resolved = await resolveSolanaDappTokenTransfers(review, f.connection)
    const transfer = resolved.instructions.at(-1)!
    expect(transfer.summary).toContain('1250000 raw units')
    expect(transfer.summary).toContain('an earlier instruction closes an account')
    expect(transfer.summary).not.toContain('recipient wallet')
    expect(transfer.requiresAttention).toBe(true)
  })

  it.each([false, true])('resolves a new associated account only when creation precedes the transfer (before=%s)', async before => {
    const f = await transferFixture()
    const associatedProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
    const [ata] = await PublicKey.findProgramAddress([f.recipient.toBytes(), tokenProgram.toBytes(), f.mint.toBytes()], associatedProgram)
    const creation = new TransactionInstruction({ programId: associatedProgram, data: new Uint8Array([1]),
      keys: [f.payer.publicKey, ata, f.recipient, f.mint, SystemProgram.programId, tokenProgram].map((pubkey, index) => ({
        pubkey, isSigner: index === 0, isWritable: index < 2,
      })),
    })
    const transfer = new TransactionInstruction({ programId: tokenProgram, data: f.instruction.data,
      keys: f.instruction.keys.map(key => key.pubkey.equals(f.destination) ? { ...key, pubkey: ata } : key),
    })
    const tx = new Transaction({ feePayer: f.payer.publicKey, recentBlockhash: testBlockhash })
    if (before) tx.add(creation)
    // A duplicate idempotent create after the transfer must not hide the earlier create.
    tx.add(transfer, creation)
    const wire = encode(await tx.serialize({ requireAllSignatures: false, verifySignatures: false }))
    const review = inspectSolanaDappTransaction(wire, f.payer.publicKey.toBase58())
    const resolved = await resolveSolanaDappTokenTransfers(review, f.connection)
    const summary = resolved.instructions[before ? 1 : 0].summary
    if (before) expect(summary).toContain(`recipient wallet ${f.recipient}`)
    else expect(summary).toContain('mint or destination owner could not be verified')
  })
})

describe('external Solana transaction review', () => {
  it('requires a successful network simulation and rejects failed or unavailable simulations', async () => {
    const payer = await Keypair.generate()
    const destination = (await Keypair.generate()).publicKey
    const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: testBlockhash })
      .add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: destination, lamports: 25_000 }))
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    const response = (err: unknown) => ({
      context: { slot: 10 }, value: { err, logs: [], accounts: null, unitsConsumed: 500, returnData: null },
    }) as unknown as Awaited<ReturnType<Connection['simulateTransaction']>>
    const simulateTransaction = vi.fn(async () => response(null))

    await expect(simulateSolanaDappTransaction(encode(wire), { simulateTransaction })).resolves.toBeUndefined()
    expect(simulateTransaction).toHaveBeenCalledOnce()
    const signedSimulation = vi.fn(async (..._args: unknown[]) => response(null))
    await expect(simulateSolanaDappTransaction(encode(wire), { simulateTransaction: signedSimulation }, {
      sigVerify: true, minContextSlot: 10,
    })).resolves.toBeUndefined()
    expect(signedSimulation.mock.calls[0][1]).toMatchObject({ sigVerify: true, minContextSlot: 10 })
    simulateTransaction.mockImplementationOnce(async () => response({ InstructionError: [0, 'InsufficientFunds'] }))
    await expect(simulateSolanaDappTransaction(encode(wire), { simulateTransaction }))
      .rejects.toThrow(/did not pass Solana network simulation/)
    simulateTransaction.mockRejectedValueOnce(new Error('RPC unavailable'))
    await expect(simulateSolanaDappTransaction(encode(wire), { simulateTransaction }))
      .rejects.toThrow(/did not request a signature/)
  })

  it('decodes a legacy native transfer and requires the selected wallet to sign', async () => {
    const payer = await Keypair.generate()
    const destination = (await Keypair.generate()).publicKey
    const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: testBlockhash })
      .add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: destination, lamports: 25_000 }))
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    const review = inspectSolanaDappTransaction(encode(wire), payer.publicKey.toBase58())

    expect(review).toMatchObject({ version: 'legacy', feePayer: payer.publicKey.toBase58(), requiredSigners: [payer.publicKey.toBase58()] })
    expect(review.instructions[0]).toMatchObject({
      programName: 'System Program', summary: `Transfer 0.000025 SOL · Recipient: ${destination.toBase58()}`, requiresAttention: false,
      accounts: [payer.publicKey.toBase58(), destination.toBase58()],
    })
    const other = await Keypair.generate()
    expect(() => inspectSolanaDappTransaction(encode(wire), other.publicKey.toBase58())).toThrow('not a required signer')
  })

  it('names SPL delegate approvals and requires explicit attention', async () => {
    const owner = await Keypair.generate()
    const tokenAccount = (await Keypair.generate()).publicKey
    const delegate = (await Keypair.generate()).publicKey
    const amount = 7_500_000n
    const data = new Uint8Array(9)
    data[0] = 4
    new DataView(data.buffer).setBigUint64(1, amount, true)
    const instruction = new TransactionInstruction({
      programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
      keys: [
        { pubkey: tokenAccount, isSigner: false, isWritable: true },
        { pubkey: delegate, isSigner: false, isWritable: false },
        { pubkey: owner.publicKey, isSigner: true, isWritable: false },
      ],
      data,
    })
    const transaction = new Transaction({ feePayer: owner.publicKey, recentBlockhash: testBlockhash })
    transaction.add(instruction)
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })

    const review = inspectSolanaDappTransaction(encode(wire), owner.publicKey.toBase58())
    expect(review.instructions[0].summary).toContain(`APPROVE: delegate ${delegate.toBase58()} can spend up to ${amount} raw token units`)
    expect(review.instructions[0].requiresAttention).toBe(true)
  })

  it('shows TransferChecked amount, mint, and destination token account from the instruction bytes', async () => {
    const owner = await Keypair.generate()
    const source = (await Keypair.generate()).publicKey
    const mint = (await Keypair.generate()).publicKey
    const destinationTokenAccount = (await Keypair.generate()).publicKey
    const amount = 1_250_000n
    const decimals = 6
    const data = new Uint8Array(10)
    data[0] = 12
    new DataView(data.buffer).setBigUint64(1, amount, true)
    data[9] = decimals
    const instruction = new TransactionInstruction({
      programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
      keys: [
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: destinationTokenAccount, isSigner: false, isWritable: true },
        { pubkey: owner.publicKey, isSigner: true, isWritable: false },
      ],
      data,
    })
    const transaction = new Transaction({ feePayer: owner.publicKey, recentBlockhash: testBlockhash })
    transaction.add(instruction)
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })

    const review = inspectSolanaDappTransaction(encode(wire), owner.publicKey.toBase58())
    expect(review.instructions[0].summary).toBe(
      `Transfer 1.25 token units (instruction decimals: 6) · mint ${mint.toBase58()} · destination token account ${destinationTokenAccount.toBase58()}`,
    )
    expect(review.instructions[0].requiresAttention).toBe(true)
  })

  it('resolves the token recipient wallet and preserves the original snapshot for pre-sign comparison', async () => {
    const payer = await Keypair.generate()
    const source = (await Keypair.generate()).publicKey
    const sourceOwner = (await Keypair.generate()).publicKey
    const mint = (await Keypair.generate()).publicKey
    const destinationTokenAccount = (await Keypair.generate()).publicKey
    const recipientBefore = (await Keypair.generate()).publicKey
    const recipientAfter = (await Keypair.generate()).publicKey
    const amount = 1_250_000n
    const data = new Uint8Array(10)
    data[0] = 12
    new DataView(data.buffer).setBigUint64(1, amount, true)
    data[9] = 6
    const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: testBlockhash }).add(new TransactionInstruction({
      programId: tokenProgram,
      keys: [
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: destinationTokenAccount, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      ], data,
    }))
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    const review = inspectSolanaDappTransaction(encode(wire), payer.publicKey.toBase58())
    const makeConnection = (recipient: PublicKey) => ({
      getMultipleAccountsInfoAndContext: vi.fn(async (keys: PublicKey[]) => ({
        context: { slot: 100 },
        value: keys.map(key => {
          const address = key.toBase58()
          if (address === source.toBase58()) return tokenAccountInfo(mint, sourceOwner)
          if (address === destinationTokenAccount.toBase58()) return tokenAccountInfo(mint, recipient)
          if (address === mint.toBase58()) return tokenMintInfo(6)
          return null
        }),
      })),
    }) as unknown as Pick<Connection, 'getMultipleAccountsInfoAndContext'>

    const firstSnapshot = await resolveSolanaDappTokenTransfers(review, makeConnection(recipientBefore))
    const secondSnapshot = await resolveSolanaDappTokenTransfers(firstSnapshot, makeConnection(recipientAfter))

    expect(firstSnapshot.instructions[0].summary).toContain(`Transfer 1.25 tokens · mint ${mint.toBase58()} · recipient wallet ${recipientBefore.toBase58()}`)
    expect(firstSnapshot.instructions[0].requiresAttention).toBe(false)
    expect(firstSnapshot.tokenAccountsContextSlot).toBe(100)
    expect(secondSnapshot.instructions[0].summary).toContain(`recipient wallet ${recipientAfter.toBase58()}`)
    expect(secondSnapshot.instructions[0].summary).not.toBe(firstSnapshot.instructions[0].summary)
    expect(firstSnapshot.instructions[0].summary).toContain(`recipient wallet ${recipientBefore.toBase58()}`)
  })

  it('keeps SPL transfer review fail-closed when account or mint metadata cannot be verified', async () => {
    const payer = await Keypair.generate()
    const source = (await Keypair.generate()).publicKey
    const mint = (await Keypair.generate()).publicKey
    const destinationTokenAccount = (await Keypair.generate()).publicKey
    const data = new Uint8Array(10)
    data[0] = 12
    new DataView(data.buffer).setBigUint64(1, 2_000_000n, true)
    data[9] = 6
    const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: testBlockhash }).add(new TransactionInstruction({
      programId: tokenProgram,
      keys: [
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: destinationTokenAccount, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      ], data,
    }))
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    const review = inspectSolanaDappTransaction(encode(wire), payer.publicKey.toBase58())
    const connection = {
      getMultipleAccountsInfoAndContext: vi.fn(async (keys: PublicKey[]) => ({
        context: { slot: 100 },
        value: keys.map(key => key.toBase58() === mint.toBase58() ? tokenMintInfo(9) : null),
      })),
    } as unknown as Pick<Connection, 'getMultipleAccountsInfoAndContext'>

    const resolved = await resolveSolanaDappTokenTransfers(review, connection)
    expect(resolved.instructions[0].summary).toContain('2000000 raw units')
    expect(resolved.instructions[0].summary).toContain('instruction decimals 6 do not match mint decimals 9')
    expect(resolved.instructions[0].requiresAttention).toBe(true)
  })

  it('shows the effective recipient when an earlier instruction changes the destination token owner', async () => {
    const payer = await Keypair.generate()
    const oldRecipient = await Keypair.generate()
    const source = (await Keypair.generate()).publicKey
    const mint = (await Keypair.generate()).publicKey
    const destinationTokenAccount = (await Keypair.generate()).publicKey
    const changeOwnerData = new Uint8Array(35)
    changeOwnerData[0] = 6
    changeOwnerData[1] = 2
    changeOwnerData[2] = 1
    changeOwnerData.set(payer.publicKey.toBytes(), 3)
    const transferData = new Uint8Array(10)
    transferData[0] = 12
    new DataView(transferData.buffer).setBigUint64(1, 500_000n, true)
    transferData[9] = 6
    const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: testBlockhash })
      .add(new TransactionInstruction({
        programId: tokenProgram,
        keys: [
          { pubkey: destinationTokenAccount, isSigner: false, isWritable: true },
          { pubkey: oldRecipient.publicKey, isSigner: true, isWritable: false },
        ], data: changeOwnerData,
      }))
      .add(new TransactionInstruction({
        programId: tokenProgram,
        keys: [
          { pubkey: source, isSigner: false, isWritable: true },
          { pubkey: mint, isSigner: false, isWritable: false },
          { pubkey: destinationTokenAccount, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: false },
        ], data: transferData,
      }))
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
    const review = inspectSolanaDappTransaction(encode(wire), payer.publicKey.toBase58())
    const connection = {
      getMultipleAccountsInfoAndContext: vi.fn(async (keys: PublicKey[]) => ({
        context: { slot: 100 },
        value: keys.map(key => {
          const address = key.toBase58()
          if (address === source.toBase58()) return tokenAccountInfo(mint, payer.publicKey)
          if (address === destinationTokenAccount.toBase58()) return tokenAccountInfo(mint, oldRecipient.publicKey)
          if (address === mint.toBase58()) return tokenMintInfo(6)
          return null
        }),
      })),
    } as unknown as Pick<Connection, 'getMultipleAccountsInfoAndContext'>

    const resolved = await resolveSolanaDappTokenTransfers(review, connection)
    expect(resolved.instructions[1].summary).toContain(`recipient wallet ${payer.publicKey.toBase58()}`)
    expect(resolved.instructions[1].summary).toContain('owner changes earlier in this transaction')
    expect(resolved.instructions[1].requiresAttention).toBe(true)
  })

  it('decodes SPL SetAuthority targets and requires explicit attention', async () => {
    const owner = await Keypair.generate()
    const tokenAccount = (await Keypair.generate()).publicKey
    const nextAuthority = (await Keypair.generate()).publicKey
    const data = new Uint8Array(35)
    data[0] = 6 // SetAuthority
    data[1] = 2 // AccountOwner
    data[2] = 1 // Some(new authority)
    data.set(nextAuthority.toBytes(), 3)
    const instruction = new TransactionInstruction({
      programId: new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'),
      keys: [
        { pubkey: tokenAccount, isSigner: false, isWritable: true },
        { pubkey: owner.publicKey, isSigner: true, isWritable: false },
      ],
      data,
    })
    const transaction = new Transaction({ feePayer: owner.publicKey, recentBlockhash: testBlockhash })
    transaction.add(instruction)
    const wire = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false })

    const review = inspectSolanaDappTransaction(encode(wire), owner.publicKey.toBase58())
    expect(review.instructions[0].summary).toBe(`SET AUTHORITY: change account owner authority to ${nextAuthority.toBase58()}`)
    expect(review.instructions[0].requiresAttention).toBe(true)
  })

  it('decodes v0 transactions and marks unrecognized program instructions for user attention', async () => {
    const payer = await Keypair.generate()
    const unknownProgram = (await Keypair.generate()).publicKey
    const instruction = new TransactionInstruction({
      programId: unknownProgram,
      keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: true }],
      data: Buffer.from([1, 2, 3]),
    })
    const message = new TransactionMessage({
      payerKey: payer.publicKey, recentBlockhash: testBlockhash, instructions: [instruction],
    }).compileToV0Message()
    const wire = new VersionedTransaction(message).serialize()
    const review = inspectSolanaDappTransaction(encode(wire), payer.publicKey.toBase58())

    expect(review.version).toBe(0)
    expect(review.instructions[0]).toMatchObject({
      programId: unknownProgram.toBase58(), programName: 'Program',
      summary: 'Unrecognized program · inspect this instruction before signing', requiresAttention: true,
    })
  })

  it('resolves v0 account keys from every referenced lookup table before review', async () => {
    const payer = await Keypair.generate()
    const destination = (await Keypair.generate()).publicKey
    const table = new AddressLookupTableAccount({
      key: new PublicKey(new Uint8Array(32).fill(35)),
      state: {
        deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 1n, lastExtendedSlotStartIndex: 0,
        authority: undefined, addresses: [destination],
      },
    })
    const instruction = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: destination, lamports: 7_500 })
    const message = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: testBlockhash, instructions: [instruction] })
      .compileToV0Message([table])
    const wire = new VersionedTransaction(message).serialize()
    const encoded = encode(wire)

    expect(solanaDappLookupTableAddresses(encoded)).toEqual([table.key.toBase58()])
    expect(() => inspectSolanaDappTransaction(encoded, payer.publicKey.toBase58())).toThrow('load every referenced address table')
    const review = inspectSolanaDappTransaction(encoded, payer.publicKey.toBase58(), [table])
    expect(review.lookupTableAddresses).toEqual([table.key.toBase58()])
    expect(review.instructions[0]).toMatchObject({
      summary: `Transfer 0.0000075 SOL · Recipient: ${destination.toBase58()}`,
      accounts: [payer.publicKey.toBase58(), destination.toBase58()],
    })
  })

  it('rejects malformed, oversized, empty, and lookup-table transactions that cannot be reviewed', async () => {
    const payer = await Keypair.generate()
    expect(() => inspectSolanaDappTransaction('not-base64', payer.publicKey.toBase58())).toThrow('invalid Solana transaction')
    expect(() => inspectSolanaDappTransaction(encode(new Uint8Array(1233)), payer.publicKey.toBase58())).toThrow('invalid Solana transaction')
    const empty = await new Transaction({ feePayer: payer.publicKey, recentBlockhash: testBlockhash })
      .serialize({ requireAllSignatures: false, verifySignatures: false })
    expect(() => inspectSolanaDappTransaction(encode(empty), payer.publicKey.toBase58())).toThrow('empty or oversized')
  })
})
