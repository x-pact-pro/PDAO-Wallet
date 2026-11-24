import { PublicKey } from '@solana/web3.js'
import bs58 from 'bs58'
import { concat, getAddress, getBytes, hexlify, sha256, zeroPadValue } from 'ethers'

export type CctpNetwork = 'ethereum' | 'solana'
export type CctpIntent = Readonly<{
  sourceNetwork: CctpNetwork
  destinationNetwork: CctpNetwork
  sourceOwner: string
  destinationOwner: string
  mintRecipient: string
  amountUnits: string
  maxFeeUnits: string
  minimumReceiveUnits: string
}>
export type CctpAttestation = Readonly<{
  sourceTransaction: string
  message: string
  attestation: string
  nonce: string
  feeUnits: string
  receiveUnits: string
}>

const iris = 'https://iris-api.circle.com'
const standardFinality = 2000
const maxU64 = (1n << 64n) - 1n
const domain = { ethereum: 0, solana: 5 } as const
const usdc = {
  ethereum: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  solana: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
}
const messenger = {
  ethereum: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
  solana: 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe',
}
const tokenProgram = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const associatedTokenProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const zeroWord = '0'.repeat(64)

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid bridge data.')
  return value as Record<string, unknown>
}

function units(value: unknown) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > maxU64)
    throw new Error('Invalid native USDC amount.')
  return BigInt(value)
}

function word(network: CctpNetwork, value: unknown) {
  if (typeof value !== 'string') throw new Error('Invalid bridge account.')
  if (network === 'ethereum') {
    if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error('Invalid Ethereum bridge address.')
    return zeroPadValue(getAddress(value), 32).slice(2).toLowerCase()
  }
  const key = new PublicKey(value)
  if (key.toBase58() !== value) throw new Error('Invalid Solana bridge address.')
  return hexlify(key.toBytes()).slice(2)
}

function opposite(network: unknown): CctpNetwork {
  if (network === 'ethereum') return 'solana'
  if (network === 'solana') return 'ethereum'
  throw new Error('Choose Ethereum or Solana mainnet.')
}

// Journal validation is synchronous. Use the canonical SPL ATA seeds and web3's
// curve check so restoring a review does not require network or wallet access.
export function cctpSolanaMintRecipient(owner: string): string {
  const ownerKey = new PublicKey(owner)
  if (ownerKey.toBase58() !== owner || !PublicKey.isOnCurve(ownerKey.toBytes()))
    throw new Error('Select the recipient’s Solana wallet address. Token accounts and program-derived addresses cannot receive this wallet route.')
  const seeds = [ownerKey.toBytes(), tokenProgram.toBytes(), new PublicKey(usdc.solana).toBytes()]
  const marker = new TextEncoder().encode('ProgramDerivedAddress')
  for (let bump = 255; bump >= 0; bump--) {
    const candidate = getBytes(sha256(concat([...seeds, Uint8Array.of(bump), associatedTokenProgram.toBytes(), marker])))
    if (!PublicKey.isOnCurve(candidate)) return new PublicKey(candidate).toBase58()
  }
  throw new Error('Could not derive the destination USDC account.')
}

export function assertCctpIntent(value: unknown): asserts value is CctpIntent {
  const row = record(value)
  const destination = opposite(row.sourceNetwork)
  const source = opposite(destination)
  if (row.destinationNetwork !== destination) throw new Error('Bridge networks do not match.')
  const ownerWord = word(source, row.sourceOwner)
  const receiverWord = word(destination, row.destinationOwner)
  const recipientWord = word(destination, row.mintRecipient)
  if (ownerWord === zeroWord || receiverWord === zeroWord) throw new Error('Select a bridge account.')
  if (destination === 'solana') {
    if (row.mintRecipient !== cctpSolanaMintRecipient(row.destinationOwner as string))
      throw new Error('The destination must be the recipient’s native USDC account.')
  } else if (recipientWord !== receiverWord) throw new Error('The Ethereum USDC recipient changed.')
  const gross = units(row.amountUnits), fee = units(row.maxFeeUnits)
  if (gross <= fee || units(row.minimumReceiveUnits) !== gross - fee)
    throw new Error('USDC amount, fee ceiling and minimum received do not match.')
}

function sourceReference(network: CctpNetwork, reference: unknown) {
  if (typeof reference !== 'string') throw new Error('Missing original burn reference.')
  if (network === 'ethereum' && /^0x[0-9a-fA-F]{64}$/.test(reference)) return reference.toLowerCase()
  if (network === 'solana' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(reference) && bs58.decode(reference).length === 64) return reference
  throw new Error('Invalid source transaction reference.')
}

function request(signal: AbortSignal): RequestInit {
  return {
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    headers: { accept: 'application/json' }, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
  }
}

// Use the selected domain pair's standard-transfer fee. The signed maxFee is in six-decimal USDC units.
export async function readCctpQuote(sourceNetwork: CctpNetwork, amountUnits: string, signal: AbortSignal) {
  const destination = opposite(sourceNetwork)
  const amount = units(amountUnits)
  if (!amount) throw new Error('Enter a positive USDC amount.')
  const started = Date.now()
  const response = await fetch(`${iris}/v2/burn/USDC/fees/${domain[sourceNetwork]}/${domain[destination]}`, request(signal))
  if (!response.ok) throw new Error(`Circle fee lookup returned HTTP ${response.status}.`)
  const data: unknown = await response.json()
  const rows = Array.isArray(data) ? data.filter(row => row?.finalityThreshold === standardFinality) : []
  const rate: unknown = rows[0]?.minimumFee
  if (rows.length !== 1 || typeof rate !== 'number' || rate < 0 || rate >= 10_000 ||
      !/^\d+(?:\.\d{1,6})?$/.test(String(rate))) throw new Error('Circle standard USDC fee is unavailable.')
  const [integer, fraction = ''] = String(rate).split('.')
  const numerator = BigInt(integer + fraction), denominator = 10_000n * 10n ** BigInt(fraction.length)
  const fee = (amount * numerator + denominator - 1n) / denominator
  if (fee >= amount) throw new Error('The fee would consume the entire USDC transfer.')
  return { maxFeeUnits: fee.toString(), minimumReceiveUnits: (amount - fee).toString(), observedAt: started, expiresAt: started + 30_000 }
}

function unpack(raw: unknown) {
  // 148-byte V2 header + 228-byte V2 burn message. This route uses depositForBurn without hook data.
  if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]{752}$/.test(raw)) throw new Error('Unexpected CCTP burn message format.')
  const bytes = raw.slice(2).toLowerCase()
  const field = (offset: number, size: number) => bytes.slice(offset * 2, (offset + size) * 2)
  const integer = (offset: number, size: number) => BigInt(`0x${field(offset, size)}`)
  return {
    version: integer(0, 4), source: integer(4, 4), destination: integer(8, 4), nonce: field(12, 32),
    sender: field(44, 32), recipient: field(76, 32), caller: field(108, 32),
    minFinality: integer(140, 4), executedFinality: integer(144, 4), bodyVersion: integer(148, 4),
    token: field(152, 32), mintRecipient: field(184, 32), amount: integer(216, 32), owner: field(248, 32),
    maxFee: integer(280, 32), fee: integer(312, 32), expiration: integer(344, 32),
  }
}

function matchBurn(intent: CctpIntent, message: ReturnType<typeof unpack>) {
  const src = intent.sourceNetwork, dst = intent.destinationNetwork
  if (message.version !== 1n || message.bodyVersion !== 1n || message.source !== BigInt(domain[src]) ||
      message.destination !== BigInt(domain[dst]) || message.minFinality !== BigInt(standardFinality) ||
      message.sender !== word(src, messenger[src]) || message.recipient !== word(dst, messenger[dst]) ||
      message.caller !== zeroWord || message.token !== word(src, usdc[src]) || message.owner !== word(src, intent.sourceOwner) ||
      message.mintRecipient !== word(dst, intent.mintRecipient) || message.amount !== units(intent.amountUnits) ||
      message.maxFee !== units(intent.maxFeeUnits)) throw new Error('Circle message differs from the original reviewed burn.')
}

export function checkOriginal(intent: CctpIntent, raw: string) {
  assertCctpIntent(intent)
  const original = unpack(raw)
  matchBurn(intent, original)
  if (original.nonce !== zeroWord || original.executedFinality !== 0n || original.fee !== 0n || original.expiration !== 0n)
    throw new Error('The source message must come from the original finalized burn.')
}

export function validateCctpAttestation(intent: CctpIntent, sourceMessage: string, result: CctpAttestation) {
  checkOriginal(intent, sourceMessage)
  sourceReference(intent.sourceNetwork, result.sourceTransaction)
  const signed = unpack(result.message)
  matchBurn(intent, signed)
  if (signed.nonce === zeroWord || `0x${signed.nonce}` !== result.nonce || signed.executedFinality < BigInt(standardFinality) ||
      signed.fee > signed.maxFee || signed.fee !== units(result.feeUnits) ||
      signed.amount - signed.fee !== units(result.receiveUnits) || !/^0x(?:[0-9a-fA-F]{130}){1,16}$/.test(result.attestation))
    throw new Error('Circle attestation does not satisfy the signed transfer terms.')
}

export async function readCctpAttestation(intent: CctpIntent, sourceTransaction: string, sourceMessage: string, signal: AbortSignal): Promise<CctpAttestation | null> {
  checkOriginal(intent, sourceMessage)
  const original = sourceReference(intent.sourceNetwork, sourceTransaction)
  const url = new URL(`${iris}/v2/messages/${domain[intent.sourceNetwork]}`)
  url.searchParams.set('transactionHash', original)
  const response = await fetch(url, request(signal))
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`Circle attestation lookup returned HTTP ${response.status}.`)
  const rows: unknown = record(await response.json()).messages
  if (Array.isArray(rows) && !rows.length) return null
  // The wallet creates a single CCTP burn. Multiple messages under one hash need separate log-index recovery.
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error('The original transaction did not resolve to one Circle message.')
  const row = record(rows[0])
  if (row.cctpVersion !== 2) throw new Error('Unexpected CCTP version.')
  if (row.status === 'pending_confirmations') return null
  if (row.status !== 'complete' || typeof row.attestation !== 'string' || typeof row.message !== 'string')
    throw new Error('Circle has not returned a usable attestation.')
  const decoded = unpack(row.message)
  const result = {
    sourceTransaction: original, message: row.message, attestation: row.attestation,
    nonce: `0x${decoded.nonce}`, feeUnits: decoded.fee.toString(), receiveUnits: (decoded.amount - decoded.fee).toString(),
  }
  validateCctpAttestation(intent, sourceMessage, result)
  return result
}
