import { describe, expect, it, vi } from 'vitest'
import { PublicKey } from '@solana/web3.js'
import bs58 from 'bs58'
import { concat, hexlify, keccak256, solidityPacked, zeroPadValue } from 'ethers'
import { cctpSolanaMintRecipient, type CctpAttestation, type CctpIntent } from './cctpStatus'
import { createNativeRpc } from './nativeSend'
import {
  CCTP_ETHEREUM_TOKEN_MESSENGER, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, CCTP_ETHEREUM_TOKEN_MINTER, CCTP_ETHEREUM_USDC,
  CCTP_SOLANA_TOKEN_MESSENGER, CCTP_SOLANA_USDC, CCTP_UNRESTRICTED_CALLER,
  CctpHandoffNotInvokedError, CctpSubmissionPendingError, CctpUserRejectedError,
  cctpEthereumBurnData, observeCctpEthereum, parseCctpV2Message, readCctpEthereumAllowance,
  readCctpEthereumBurn, readCctpEthereumDestinationReadiness, readCctpEthereumDestinationReceipt, recoverCctpEthereum,
  reviewCctpEthereum, submitCctpEthereum, validateCctpV2Message, verifyCctpAttestation,
  type CctpEthereumPending,
} from './cctpEthereum'
import {
  fixtureAttesters, fixtureMessengerAbi, fixtureSolanaMessengerWord, fixtureTransmitterAbi,
  fixtureUsdcAbi, fixtureWallet, makeCctpEthereumFixture,
} from './__fixtures__/cctpEthereumFixture'

const solOwner = 'So11111111111111111111111111111111111111112'
const solWord = (value: string) => hexlify(new PublicKey(value).toBytes())
const evmWord = (value: string) => zeroPadValue(value, 32)
const nonce = `0x${'00'.repeat(31)}01`
const solReference = bs58.encode(Uint8Array.from({ length: 64 }, (_, i) => i + 1))
const clock = () => 1000
const expiry = 30000
const amount = '5000000'

function ethereumIntent(): CctpIntent {
  return { sourceNetwork: 'ethereum', destinationNetwork: 'solana', sourceOwner: fixtureWallet.address,
    destinationOwner: solOwner, mintRecipient: cctpSolanaMintRecipient(solOwner), amountUnits: amount, maxFeeUnits: '0', minimumReceiveUnits: amount }
}
function solanaIntent(): CctpIntent {
  return { sourceNetwork: 'solana', destinationNetwork: 'ethereum', sourceOwner: solOwner,
    destinationOwner: fixtureWallet.address, mintRecipient: fixtureWallet.address, amountUnits: amount, maxFeeUnits: '0', minimumReceiveUnits: amount }
}
function message(intent: CctpIntent, attested = false) {
  const sourceEthereum = intent.sourceNetwork === 'ethereum'
  return solidityPacked(
    ['uint32', 'uint32', 'uint32', 'bytes32', 'bytes32', 'bytes32', 'bytes32', 'uint32', 'uint32',
      'uint32', 'bytes32', 'bytes32', 'uint256', 'bytes32', 'uint256', 'uint256', 'uint256'],
    [1, sourceEthereum ? 0 : 5, sourceEthereum ? 5 : 0, attested ? nonce : CCTP_UNRESTRICTED_CALLER,
      sourceEthereum ? evmWord(CCTP_ETHEREUM_TOKEN_MESSENGER) : solWord(CCTP_SOLANA_TOKEN_MESSENGER),
      sourceEthereum ? solWord(CCTP_SOLANA_TOKEN_MESSENGER) : evmWord(CCTP_ETHEREUM_TOKEN_MESSENGER),
      CCTP_UNRESTRICTED_CALLER, 2000, attested ? 2000 : 0, 1,
      sourceEthereum ? evmWord(CCTP_ETHEREUM_USDC) : solWord(CCTP_SOLANA_USDC),
      sourceEthereum ? solWord(intent.mintRecipient) : evmWord(intent.mintRecipient), BigInt(intent.amountUnits),
      sourceEthereum ? evmWord(intent.sourceOwner) : solWord(intent.sourceOwner), BigInt(intent.maxFeeUnits), 0, 0],
  ).toLowerCase()
}
function proof(intent: CctpIntent): CctpAttestation {
  const attested = message(intent, true)
  return { sourceTransaction: solReference, message: attested,
    attestation: hexlify(concat(fixtureAttesters.map(wallet => wallet.signingKey.sign(keccak256(attested)).serialized))),
    nonce, feeUnits: '0', receiveUnits: amount }
}
function eventLog(abi: typeof fixtureUsdcAbi, name: string, values: unknown[], address: string) {
  const event = abi.getEvent(name)
  if (!event) throw new Error('Missing fixture event.')
  return { address, ...abi.encodeEventLog(event, values), removed: false }
}
function sourceLogs(intent: CctpIntent) {
  return [
    eventLog(fixtureTransmitterAbi, 'MessageSent', [message(intent)], CCTP_ETHEREUM_MESSAGE_TRANSMITTER),
    eventLog(fixtureMessengerAbi, 'DepositForBurn', [CCTP_ETHEREUM_USDC, BigInt(amount), fixtureWallet.address,
      solWord(intent.mintRecipient), 5, fixtureSolanaMessengerWord, CCTP_UNRESTRICTED_CALLER, 0, 2000, '0x'], CCTP_ETHEREUM_TOKEN_MESSENGER),
  ]
}
const localSigner = { kind: 'local' as const, sign: (transaction: Parameters<typeof fixtureWallet.signTransaction>[0]) => fixtureWallet.signTransaction(transaction) }

function delayedTransport(request: typeof fetch, latency: number) {
  let time = 1000
  let scheduled = false
  const pending: Array<{ due: number; resolve: () => void }> = []
  function pump() {
    scheduled = false
    const due = Math.min(...pending.map(item => item.due))
    time = Math.max(time, due)
    const ready = pending.filter(item => item.due <= time)
    for (const item of ready) pending.splice(pending.indexOf(item), 1)
    ready.forEach(item => item.resolve())
    if (pending.length && !scheduled) { scheduled = true; queueMicrotask(pump) }
  }
  const fetchWithLatency: typeof fetch = async (...args) => {
    await new Promise<void>(resolve => {
      pending.push({ due: time + latency, resolve })
      if (!scheduled) { scheduled = true; queueMicrotask(pump) }
    })
    return request(...args)
  }
  return { request: fetchWithLatency, now: () => time, advance: (ms: number) => { time += ms } }
}

describe('CCTP V2 Ethereum', () => {
  it('parses exact hook-free messages and verifies sorted enabled signatures over the full bytes', () => {
    const intent = solanaIntent(), attestation = proof(intent), source = parseCctpV2Message(message(intent))
    expect(source.nonce).toBe(CCTP_UNRESTRICTED_CALLER)
    const expected = { sourceDomain: 5, destinationDomain: 0, sender: solWord(CCTP_SOLANA_TOKEN_MESSENGER),
      recipient: evmWord(CCTP_ETHEREUM_TOKEN_MESSENGER), destinationCaller: CCTP_UNRESTRICTED_CALLER,
      burnToken: solWord(CCTP_SOLANA_USDC), mintRecipient: evmWord(intent.mintRecipient), messageSender: solWord(intent.sourceOwner),
      amount, maxFee: '0' }
    expect(validateCctpV2Message(attestation.message, expected).nonce).toBe(nonce)
    const trust = { attesters: fixtureAttesters.map(wallet => wallet.address), threshold: 2 }
    expect(verifyCctpAttestation(attestation.message, attestation.attestation, trust)).toHaveLength(2)
    expect(() => validateCctpV2Message(attestation.message, { ...expected, amount: '1' })).toThrow(/amount/i)
    expect(() => parseCctpV2Message(`${attestation.message}00`)).toThrow(/message/i)
    expect(() => verifyCctpAttestation(attestation.message, attestation.attestation, { ...trust, attesters: [fixtureWallet.address, trust.attesters[1]] })).toThrow(/attestation/i)
    const reversed = `0x${attestation.attestation.slice(132)}${attestation.attestation.slice(2, 132)}`
    expect(() => verifyCctpAttestation(attestation.message, reversed, trust)).toThrow(/sorted/i)
  })

  it('checks pinned deployment and destination pause, blacklist and provisional gas floor', async () => {
    const fixture = makeCctpEthereumFixture(), intent = solanaIntent()
    const ready = await readCctpEthereumDestinationReadiness(fixture.rpc, intent, fixture.address)
    expect(ready.provisionalGasUnits).toBe('1000000')
    fixture.state.blacklisted = true
    await expect(readCctpEthereumDestinationReadiness(fixture.rpc, intent, fixture.address)).rejects.toThrow(/restricted/i)
    fixture.state.blacklisted = false
    fixture.state.ethBalance = 1n
    await expect(readCctpEthereumDestinationReadiness(fixture.rpc, intent, fixture.address)).rejects.toThrow(/gas headroom/i)
    fixture.state.ethBalance = 10n ** 18n
    fixture.state.overrides.set(`${CCTP_ETHEREUM_TOKEN_MINTER.toLowerCase()}:getLocalToken`, fixture.address)
    await expect(readCctpEthereumDestinationReadiness(fixture.rpc, intent, fixture.address)).rejects.toThrow(/mapping/i)
    fixture.state.overrides.delete(`${CCTP_ETHEREUM_TOKEN_MINTER.toLowerCase()}:getLocalToken`)
    fixture.state.overrides.set(`code:${CCTP_ETHEREUM_TOKEN_MINTER.toLowerCase()}`, '0x00')
    await expect(readCctpEthereumDestinationReadiness(fixture.rpc, intent, fixture.address)).rejects.toThrow(/TokenMinter code changed/i)
  })

  it('reviews exact approval and burn, persists the hash before one send, and recovers the finalized source event', async () => {
    const fixture = makeCctpEthereumFixture(), intent = ethereumIntent(), saved: CctpEthereumPending[] = []
    expect((await readCctpEthereumAllowance(fixture.rpc, fixture.address)).allowanceUnits).toBe('0')
    const approval = await reviewCctpEthereum({ rpc: fixture.rpc, phase: 'approval', intent, payer: fixture.address, expiresAt: expiry, now: clock })
    const decoded = fixtureUsdcAbi.decodeFunctionData('approve', approval.data)
    expect(decoded[0]).toBe(CCTP_ETHEREUM_TOKEN_MESSENGER)
    expect(decoded[1]).toBe(BigInt(amount))
    const submitted = await submitCctpEthereum({ rpc: fixture.rpc, review: approval, signer: localSigner, isCurrent: () => true,
      persist: async value => { saved.push(value) }, now: clock })
    expect(saved[0].reference).toBe(submitted.reference)
    expect(saved[0].acknowledged).toBe(false)
    expect(fixture.state.calls.filter(call => call.method === 'eth_sendRawTransaction')).toHaveLength(1)
    fixture.finalize(submitted.reference!, [eventLog(fixtureUsdcAbi, 'Approval', [fixture.address, CCTP_ETHEREUM_TOKEN_MESSENGER, BigInt(amount)], CCTP_ETHEREUM_USDC)])
    expect((await observeCctpEthereum({ rpc: fixture.rpc, pending: submitted })).status).toBe('finalized')
    fixture.state.allowance = BigInt(amount); fixture.state.nonce++
    const burn = await reviewCctpEthereum({ rpc: fixture.rpc, phase: 'burn', intent, payer: fixture.address, expiresAt: expiry, now: clock })
    const args = fixtureMessengerAbi.decodeFunctionData('depositForBurn', burn.data)
    expect(args[0]).toBe(BigInt(amount)); expect(args[1]).toBe(5n); expect(args[2].toLowerCase()).toBe(solWord(intent.mintRecipient))
    expect(args[3]).toBe(CCTP_ETHEREUM_USDC); expect(args[4]).toBe(CCTP_UNRESTRICTED_CALLER); expect(args[5]).toBe(0n); expect(args[6]).toBe(2000n)
    const burned = await submitCctpEthereum({ rpc: fixture.rpc, review: burn, signer: localSigner, isCurrent: () => true, persist: async () => {}, now: clock })
    fixture.finalize(burned.reference!, sourceLogs(intent))
    expect((await readCctpEthereumBurn(intent, burned.reference!, fixture.rpc)).sourceMessage).toBe(message(intent))
    const historicalBlock = { number: '0x100', hash: `0x${'ab'.repeat(32)}` }
    fixture.state.historicalBlocks.set(historicalBlock.number, historicalBlock)
    fixture.finalize(burned.reference!, sourceLogs(intent), '0x1', historicalBlock)
    expect((await readCctpEthereumBurn(intent, burned.reference!, fixture.rpc)).sourceMessage).toBe(message(intent))
    fixture.state.overrides.set(`code:${CCTP_ETHEREUM_TOKEN_MESSENGER.toLowerCase()}:${historicalBlock.number}`, '0x00')
    await expect(readCctpEthereumBurn(intent, burned.reference!, fixture.rpc)).rejects.toThrow(/different Circle deployment/i)
    fixture.state.overrides.delete(`code:${CCTP_ETHEREUM_TOKEN_MESSENGER.toLowerCase()}:${historicalBlock.number}`)
    const observed = await observeCctpEthereum({ rpc: fixture.rpc, pending: burned })
    expect(observed.status).toBe('finalized'); expect(observed.sourceMessage).toBe(message(intent))
    await expect(readCctpEthereumBurn({ ...intent, amountUnits: '1', minimumReceiveUnits: '1' }, burned.reference!, fixture.rpc)).rejects.toThrow(/match/i)
    expect(cctpEthereumBurnData(intent)).toBe(burn.data)
  })

  it('keeps a lost local submission acknowledgement bound to the original hash and never repeats the send', async () => {
    const fixture = makeCctpEthereumFixture(), intent = ethereumIntent(), saved: CctpEthereumPending[] = []
    fixture.state.loseSendAck = true
    const review = await reviewCctpEthereum({ rpc: fixture.rpc, phase: 'approval', intent, payer: fixture.address, expiresAt: expiry, now: clock })
    let failure: unknown
    try { await submitCctpEthereum({ rpc: fixture.rpc, review, signer: localSigner, isCurrent: () => true, persist: async value => { saved.push(value) }, now: clock }) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(CctpSubmissionPendingError)
    expect(saved).toHaveLength(1)
    expect(saved[0].reference).toMatch(/^0x[0-9a-f]{64}$/)
    expect(fixture.state.calls.filter(call => call.method === 'eth_sendRawTransaction')).toHaveLength(1)
    expect((await observeCctpEthereum({ rpc: fixture.rpc, pending: saved[0] })).status).toBe('pending')
  })

  it('does not broadcast when the signed reference cannot be durably stored', async () => {
    const fixture = makeCctpEthereumFixture(), intent = ethereumIntent()
    const review = await reviewCctpEthereum({ rpc: fixture.rpc, phase: 'approval', intent, payer: fixture.address, expiresAt: expiry, now: clock })
    await expect(submitCctpEthereum({ rpc: fixture.rpc, review, signer: localSigner, isCurrent: () => true,
      persist: async () => { throw new Error('storage unavailable') }, now: clock })).rejects.toThrow('storage unavailable')
    expect(fixture.state.calls.filter(call => call.method === 'eth_sendRawTransaction')).toHaveLength(0)
  })

  it('completes source review and pre-sign revalidation with 500ms transport latency and human review time', async () => {
    const fixture = makeCctpEthereumFixture(), delay = delayedTransport(fixture.request, 500), intent = ethereumIntent()
    const rpc = createNativeRpc({ evm: ['https://fixture.invalid'], solana: [] }, delay.request)
    const start = delay.now()
    const review = await reviewCctpEthereum({ rpc, phase: 'source', intent, payer: fixture.address, reviewDurationMs: 120_000, now: delay.now })
    const reviewedAt = delay.now()
    expect(review.phase).toBe('approval')
    expect(reviewedAt - start).toBeLessThan(30_000)
    expect(review.expiresAt - reviewedAt).toBe(120_000)
    delay.advance(45_000)
    const submitted = await submitCctpEthereum({ rpc, review, signer: localSigner, persist: async () => {}, isCurrent: () => true, now: delay.now })
    expect(submitted.reference).toMatch(/^0x[0-9a-f]{64}$/)
    expect(delay.now()).toBeLessThan(review.expiresAt)
    expect(fixture.state.calls.filter(call => call.method === 'eth_sendRawTransaction')).toHaveLength(1)
  })

  it('distinguishes an explicit wallet rejection and a pre-invocation invalidation from an ambiguous handoff', async () => {
    const fixture = makeCctpEthereumFixture(), intent = ethereumIntent(), saved: CctpEthereumPending[] = []
    const review = await reviewCctpEthereum({ rpc: fixture.rpc, phase: 'approval', intent, payer: fixture.address, expiresAt: expiry, now: clock })
    const provider = { request: vi.fn(async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return '0x1'
      if (method === 'eth_accounts') return [fixture.address]
      throw Object.assign(new Error('rejected'), { code: 4001 })
    }) }
    await expect(submitCctpEthereum({ rpc: fixture.rpc, review, signer: { kind: 'external', provider },
      persist: async value => { saved.push(value) }, isCurrent: () => true, now: clock })).rejects.toBeInstanceOf(CctpUserRejectedError)
    expect(saved[0].reference).toBeNull()
    const invoked = vi.fn(async ({ method }: { method: string }) => method === 'eth_chainId' ? '0x1' : [fixture.address])
    await expect(submitCctpEthereum({ rpc: fixture.rpc, review, signer: { kind: 'external', provider: { request: invoked } },
      persist: async () => {}, isCurrent: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false), now: clock }))
      .rejects.toBeInstanceOf(CctpHandoffNotInvokedError)
    expect(invoked.mock.calls.filter(([arg]) => arg.method === 'eth_sendTransaction')).toHaveLength(0)
  })

  it('requires an independently read source and live attesters before receive, then proves the finalized nonce and USDC mint', async () => {
    const fixture = makeCctpEthereumFixture(), intent = solanaIntent(), attestation = proof(intent)
    const sourceMessage = message(intent)
    const readSolanaBurn = vi.fn(async () => ({ sourceMessage, sourceTransaction: solReference, slot: 123 }))
    const review = await reviewCctpEthereum({ rpc: fixture.rpc, phase: 'receive', intent, payer: fixture.address,
      expiresAt: expiry, now: clock, attestation, readSolanaBurn })
    const sent = await submitCctpEthereum({ rpc: fixture.rpc, review, signer: localSigner, persist: async () => {},
      isCurrent: () => true, now: clock, readSolanaBurn, refreshAttestation: async () => attestation })
    expect(readSolanaBurn).toHaveBeenCalledTimes(2)
    const parsed = parseCctpV2Message(attestation.message)
    fixture.state.used = true
    fixture.finalize(sent.reference!, [
      eventLog(fixtureTransmitterAbi, 'MessageReceived', [fixture.address, 5, nonce, parsed.sender, 2000,
        `0x${attestation.message.slice(2 + 148 * 2)}`], CCTP_ETHEREUM_MESSAGE_TRANSMITTER),
      eventLog(fixtureUsdcAbi, 'Transfer', ['0x0000000000000000000000000000000000000000', intent.mintRecipient, BigInt(amount)], CCTP_ETHEREUM_USDC),
    ])
    expect((await observeCctpEthereum({ rpc: fixture.rpc, pending: sent })).status).toBe('finalized')
    const relay = await readCctpEthereumDestinationReceipt(fixture.rpc, intent, attestation, sourceMessage, sent.reference!)
    expect(relay).toMatchObject({ reference: sent.reference, payer: fixture.address, nonce, receiveUnits: amount })
    fixture.state.receipts.get(sent.reference!)!.logs = [
      eventLog(fixtureTransmitterAbi, 'MessageReceived', [fixture.address, 5, nonce, parsed.sender, 2000,
        `0x${attestation.message.slice(2 + 148 * 2)}`], CCTP_ETHEREUM_MESSAGE_TRANSMITTER),
      eventLog(fixtureUsdcAbi, 'Transfer', ['0x0000000000000000000000000000000000000000', intent.mintRecipient, BigInt(amount) - 1n], CCTP_ETHEREUM_USDC),
    ]
    await expect(readCctpEthereumDestinationReceipt(fixture.rpc, intent, attestation, sourceMessage, sent.reference!)).rejects.toThrow(/USDC mint/i)
    await expect(reviewCctpEthereum({ rpc: fixture.rpc, phase: 'receive', intent, payer: fixture.address,
      expiresAt: expiry, now: clock, attestation: { ...attestation, message: `${attestation.message.slice(0, -2)}01` }, readSolanaBurn })).rejects.toThrow()
  })

  it('accepts a distinct direct relayer only when its finalized receipt proves the recipient and nonce', async () => {
    const fixture = makeCctpEthereumFixture(), intent = solanaIntent(), attestation = proof(intent), sourceMessage = message(intent)
    const payer = fixtureAttesters[0]
    const readSolanaBurn = async () => ({ sourceMessage, sourceTransaction: solReference, slot: 123 })
    const review = await reviewCctpEthereum({ rpc: fixture.rpc, phase: 'receive', intent, payer: payer.address,
      expiresAt: expiry, now: clock, attestation, readSolanaBurn })
    const sent = await submitCctpEthereum({ rpc: fixture.rpc, review,
      signer: { kind: 'local', sign: transaction => payer.signTransaction(transaction) },
      persist: async () => {}, isCurrent: () => true, now: clock, readSolanaBurn, refreshAttestation: async () => attestation })
    fixture.state.used = true
    const parsed = parseCctpV2Message(attestation.message)
    fixture.finalize(sent.reference!, [
      eventLog(fixtureTransmitterAbi, 'MessageReceived', [payer.address, 5, nonce, parsed.sender, 2000,
        `0x${attestation.message.slice(2 + 148 * 2)}`], CCTP_ETHEREUM_MESSAGE_TRANSMITTER),
      eventLog(fixtureUsdcAbi, 'Transfer', ['0x0000000000000000000000000000000000000000', intent.mintRecipient, BigInt(amount)], CCTP_ETHEREUM_USDC),
    ])
    const receipt = await readCctpEthereumDestinationReceipt(fixture.rpc, intent, attestation, sourceMessage, sent.reference!)
    expect(receipt.payer).toBe(payer.address)
    expect(receipt.payer).not.toBe(intent.destinationOwner)
  })

  it('recovers an external handoff only when its original transaction matches the review', async () => {
    const fixture = makeCctpEthereumFixture(), intent = ethereumIntent(), saved: CctpEthereumPending[] = []
    const review = await reviewCctpEthereum({ rpc: fixture.rpc, phase: 'approval', intent, payer: fixture.address, expiresAt: expiry, now: clock })
    let original = ''
    const provider = { request: async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return '0x1'
      if (method === 'eth_accounts') return [fixture.address]
      const wire = await fixtureWallet.signTransaction({ to: review.to, data: review.data, value: 0n, gasLimit: BigInt(review.gas),
        gasPrice: BigInt(review.gasPrice), chainId: 1, nonce: review.nonce, type: 0 })
      original = fixture.registerWire(wire)
      throw new Error('lost wallet acknowledgement')
    } }
    await expect(submitCctpEthereum({ rpc: fixture.rpc, review, signer: { kind: 'external', provider }, isCurrent: () => true,
      persist: async value => { saved.push(value) }, now: clock })).rejects.toBeInstanceOf(CctpSubmissionPendingError)
    expect(saved[0].reference).toBeNull()
    const transaction = fixture.state.transactions.get(original)!
    transaction.gasPrice = '0xffffffffffffffff'
    await expect(recoverCctpEthereum(fixture.rpc, saved[0], original)).rejects.toThrow(/reviewed network fee/i)
    transaction.gasPrice = `0x${BigInt(review.gasPrice).toString(16)}`
    expect((await recoverCctpEthereum(fixture.rpc, saved[0], original)).reference).toBe(original)
  })
})
