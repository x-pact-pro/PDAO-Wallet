import { afterEach, describe, expect, it, vi } from 'vitest'
import { PublicKey } from '@solana/web3.js'
import { getBytes, hexlify } from 'ethers'
import bs58 from 'bs58'
import { assertCctpIntent, cctpSolanaMintRecipient, readCctpAttestation, readCctpQuote, validateCctpAttestation, type CctpIntent } from './cctpStatus'

const ethOwner = '0x1111111111111111111111111111111111111111'
const solOwner = new PublicKey(getBytes(`0x58${'66'.repeat(31)}`))
const solUsdc = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
const solMessenger = new PublicKey('CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe')
const [solReceiver] = await PublicKey.findProgramAddress([solOwner.toBytes(),
  new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA').toBytes(), solUsdc.toBytes()],
new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'))
const ethHash = `0x${'1'.repeat(64)}`, solHash = bs58.encode(new Uint8Array(64).fill(11))
const sigs = `0x${'a'.repeat(260)}`

function fixture(reverse = false) {
  const intent: CctpIntent = {
    sourceNetwork: reverse ? 'solana' : 'ethereum', destinationNetwork: reverse ? 'ethereum' : 'solana',
    sourceOwner: reverse ? solOwner.toBase58() : ethOwner, destinationOwner: reverse ? ethOwner : solOwner.toBase58(),
    mintRecipient: reverse ? ethOwner : solReceiver.toBase58(), amountUnits: '1000000', maxFeeUnits: '10', minimumReceiveUnits: '999990',
  }
  const u = (n: number, width: number) => n.toString(16).padStart(width * 2, '0')
  const sol = (key: PublicKey) => hexlify(key.toBytes()).slice(2)
  const eth = (addr: string) => addr.slice(2).toLowerCase().padStart(64, '0')
  const ethMessenger = eth('0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d')
  const ethUsdc = eth('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48')
  const message = (signed: boolean) => '0x' + [
    u(1, 4), u(reverse ? 5 : 0, 4), u(reverse ? 0 : 5, 4), u(signed ? 83 : 0, 32),
    reverse ? sol(solMessenger) : ethMessenger, reverse ? ethMessenger : sol(solMessenger), u(0, 32), u(2000, 4),
    u(signed ? 2000 : 0, 4), u(1, 4), reverse ? sol(solUsdc) : ethUsdc,
    reverse ? eth(ethOwner) : sol(solReceiver), u(1000000, 32), reverse ? sol(solOwner) : eth(ethOwner),
    u(10, 32), u(signed ? 7 : 0, 32), u(signed ? 100 : 0, 32),
  ].join('')
  return { intent, source: message(false), signed: message(true), hash: reverse ? solHash : ethHash }
}

function api(data: unknown, status = 200) {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(data), { status }))
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}
const signal = () => new AbortController().signal
afterEach(() => vi.unstubAllGlobals())

describe('native USDC Circle fee and original burn lookup', () => {
  it('derives the wallet ATA and rejects an ATA supplied in place of its owner', () => {
    expect(cctpSolanaMintRecipient(solOwner.toBase58())).toBe(solReceiver.toBase58())
    expect(() => cctpSolanaMintRecipient(solReceiver.toBase58())).toThrow(/wallet address/)
  })
  it.each([false, true])('binds source evidence, destination and standard finality in either direction', async reverse => {
    const f = fixture(reverse)
    const fetcher = api({ messages: [{ status: 'complete', cctpVersion: 2, message: f.signed, attestation: sigs }] })
    const result = await readCctpAttestation(f.intent, f.hash, f.source, signal())
    expect(result).toMatchObject({ sourceTransaction: f.hash, message: f.signed, feeUnits: '7', receiveUnits: '999993' })
    expect(fetcher).toHaveBeenCalledWith(new URL(`https://iris-api.circle.com/v2/messages/${reverse ? 5 : 0}?transactionHash=${f.hash}`),
      expect.objectContaining({ credentials: 'omit', redirect: 'error' }))
    expect(() => validateCctpAttestation(f.intent, f.source, { ...result!, receiveUnits: '1000000' })).toThrow()
  })
  it('keeps pending, missing, ambiguous and upstream-error responses distinct', async () => {
    const f = fixture(), lookup = () => readCctpAttestation(f.intent, f.hash, f.source, signal())
    api({}, 404); expect(await lookup()).toBeNull()
    api({ messages: [{ status: 'pending_confirmations', cctpVersion: 2, message: '0x', attestation: 'PENDING' }] })
    expect(await lookup()).toBeNull()
    api({ messages: [{}, {}] }); await expect(lookup()).rejects.toThrow(/one Circle message/)
    api({}, 429); await expect(lookup()).rejects.toThrow(/429/)
  })
  it.each([0,4,8,44,76,108,140,144,148,152,184,216,248,280,312])('rejects conflicting message field at byte %s', async offset => {
    const f = fixture()
    const start = 2 + 2 * offset
    const tampered = f.signed.slice(0, start) + 'ff' + f.signed.slice(start + 2)
    // Finality can legitimately increase. This negative case specifically moves it below the approved threshold.
    const message = offset === 144 ? f.signed.slice(0, start) + '000003e8' + f.signed.slice(start + 8) : tampered
    api({ messages: [{ status: 'complete', cctpVersion: 2, message, attestation: sigs }] })
    await expect(readCctpAttestation(f.intent, f.hash, f.source, signal())).rejects.toThrow()
  })
  it('rejects a changed receiver or substituted source bytes before querying Circle', async () => {
    const f = fixture()
    expect(() => assertCctpIntent({ ...f.intent, mintRecipient: f.intent.destinationOwner })).toThrow()
    const fetcher = api({})
    await expect(readCctpAttestation(f.intent, f.hash, f.signed, signal())).rejects.toThrow(/original finalized burn/)
    await expect(readCctpAttestation(f.intent, solHash, f.source, signal())).rejects.toThrow(/reference/)
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('selects standard pricing, rounds a fractional fee up in raw units and scopes the quote by network', async () => {
    const fetcher = api([{ finalityThreshold: 1000, minimumFee: 100 }, { finalityThreshold: 2000, minimumFee: 0.025 }])
    const quote = await readCctpQuote('solana', '1000001', signal())
    expect(quote.maxFeeUnits).toBe('3')
    expect(quote.minimumReceiveUnits).toBe('999998')
    expect(quote.expiresAt - quote.observedAt).toBe(30_000)
    expect(fetcher.mock.calls[0][0]).toBe('https://iris-api.circle.com/v2/burn/USDC/fees/5/0')
  })
  it('preserves a zero fee and fails when standard pricing is missing or conflicting', async () => {
    const standard = { finalityThreshold: 2000, minimumFee: 0 }
    api([standard]); expect((await readCctpQuote('ethereum', '9', signal())).minimumReceiveUnits).toBe('9')
    api([standard, standard]); await expect(readCctpQuote('ethereum', '9', signal())).rejects.toThrow()
    api([{ finalityThreshold: 1000, minimumFee: 0 }]); await expect(readCctpQuote('ethereum', '9', signal())).rejects.toThrow()
  })
})
