import { ed25519 } from '@noble/curves/ed25519'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { SolanaSignMessage, type SolanaSignMessageFeature } from '@solana/wallet-standard-features'
import bs58 from 'bs58'
import type { ConnectedExternalWallet } from './externalWallets'
import { delegationDraftFromAmounts as convertDelegationDraftFromAmounts, type DelegationAmountInputs } from './delegationAmounts'
import { parseTradePriceReview, tradePriceSummary } from './executionPrice'
import { SOL_MINT } from './jupiterOrder'
import { PDAO_JUPITER_FEE_BPS } from './jupiterPlatformFee'
import { ownerSigner, supportsOwnerMessage, type LocalMandate, type MandateScope } from './localMandate'
import { decodeBase64, encodeBase64, PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC } from './privatepay'
import { exact, SOL_ASSET, validateMandate } from './spr-bot-wire.mjs'

export type TradeStrategy = 'momentum' | 'mean_reversion' | 'dca'
export type PublicTradeMandate = Extract<LocalMandate, { action: 'trade' }> & Readonly<{ venue: 'jupiter'; strategy: TradeStrategy }>
export type PreparedDelegation = Readonly<{ mandate: PublicTradeMandate; sourceSignature: string }>
export type ApprovedDelegation = PreparedDelegation & Readonly<{ ownerSignature: string }>
type Revocation = Readonly<{ scope: MandateScope; ownerSignature: string }>
export type DelegationState = 'active' | 'scheduled' | 'expired' | 'revoked'
export type DelegationStatus = Readonly<{
  state: DelegationState; executable: boolean; reason: 'BOT_TRADE_NOT_CONFIGURED' | null;
  asOf: number; orders: number; totalUnits: string; totalFee: string; dailyUnits: string; dailyFee: string
}>
type DelegationCapability = Readonly<{
  mode: 'public_trade'; network: 'solana-mainnet'; venues: readonly ['jupiter'];
  signingDomain: typeof signingDomain; strategies: readonly TradeStrategy[]
} & ({ executable: true; reason: null } | { executable: false; reason: 'BOT_TRADE_NOT_CONFIGURED' })>
export type DelegationAvailability =
  | Readonly<{ state: 'available'; executable: true; strategies: readonly TradeStrategy[] }>
  | Readonly<{ state: 'unavailable' }>
export type DelegationDraft = Readonly<{
  owner: string; agent: string; sourceAccount: string; direction: 'sol' | 'usdc'; strategy: TradeStrategy;
  maxOrderUnits: string; maxDailyUnits: string; maxTotalUnits: string;
  maxOrderFee: string; maxDailyFee: string; maxTotalFee: string;
  minRateNumerator: string; minRateDenominator: string; maxOrders: string; lifetimeHours: string;
}>
export type { DelegationAmountInputs } from './delegationAmounts'
/** Convert customer amounts without changing the signed integer mandate format. */
export function delegationDraftFromAmounts(values: DelegationAmountInputs): DelegationDraft {
  return convertDelegationDraftFromAmounts(values)
}

type SignatureKind = 'source-binding' | 'mandate' | 'revoke'
export type LocalMandateSigner = Readonly<{
  /** Stable local-wallet identity (include the encrypted record revision). */
  id: string
  address: string
  signMessage(message: Uint8Array): Promise<Uint8Array>
}>
type SignContext = {
  wallets: () => readonly ConnectedExternalWallet[]
  localSigners?: () => readonly LocalMandateSigner[]
  signal: AbortSignal
}
const route = `${PRIVATEPAY_ORIGIN}/api/bot-trades`
const signingDomain = 'PrivateDAO Exchange public trade v2'
export const tradeStrategyLabels: Readonly<Record<TradeStrategy, string>> = Object.freeze({
  momentum: 'Momentum', mean_reversion: 'Mean reversion', dca: 'DCA',
})
const strategies = Object.keys(tradeStrategyLabels) as TradeStrategy[]
// The Exchange's shared mandate schema includes this fixed program identifier for public trade terms.
const defaultRing = 'ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW'
const maxResponseBytes = 16_384
const mandateStates: readonly DelegationState[] = ['active', 'scheduled', 'expired', 'revoked']
const capabilityUnavailable = 'Public delegated trading is unavailable from Agent Exchange.'
const scopeKeys = ['owner', 'agent', 'mandateId', 'mandateDigest'] as const

class DelegationError extends Error {
  readonly code?: string
  readonly status: number
  constructor(message: string, status: number, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

function knownStrategy(value: unknown): value is TradeStrategy {
  return strategies.some(strategy => strategy === value)
}

export function strategyFromSavedPolicy(value: string): TradeStrategy | undefined {
  return strategies.find(strategy => tradeStrategyLabels[strategy] === value)
}

function validatePublicMandate(value: unknown): PublicTradeMandate {
  if (!value || typeof value !== 'object') throw new Error('Invalid public trading mandate.')
  exact(value, Object.keys(value))
  const { strategy, ...terms } = value as Record<string, unknown>
  if (!knownStrategy(strategy)) throw new Error('Select a supported public trading strategy.')
  const m = validateMandate(terms)
  if (m.action !== 'trade' || m.venue !== 'jupiter' || m.privacy !== 'mixed' || m.agent === m.sourceAccount ||
      !((m.assetMint === SOL_ASSET && m.destination === PRIVATEPAY_USDC) ||
        (m.assetMint === PRIVATEPAY_USDC && m.destination === SOL_ASSET))) {
    throw new Error('Only public Jupiter SOL/USDC mandates for a separate agent and dedicated source are accepted.')
  }
  return { ...m, venue: m.venue, strategy }
}

export function buildDelegationMandate(draft: DelegationDraft, validFrom = Date.now(), mandateId: string = crypto.randomUUID()): PublicTradeMandate {
  const { owner, agent, sourceAccount, direction, strategy, maxOrderUnits, maxDailyUnits, maxTotalUnits,
    maxOrderFee, maxDailyFee, maxTotalFee, minRateNumerator, minRateDenominator, maxOrders, lifetimeHours } = draft
  if ((direction !== 'sol' && direction !== 'usdc') || !/^[1-9][0-9]{0,2}$/.test(lifetimeHours) || Number(lifetimeHours) > 168 ||
      !/^[1-9][0-9]{0,4}$/.test(maxOrders)) throw new Error('Enter a lifetime of 1–168 hours and a maximum of 1–10,000 orders.')
  return Object.freeze(validatePublicMandate({
    owner, agent, sourceAccount, mandateId, strategy, network: 'solana-mainnet', venue: 'jupiter', action: 'trade', privacy: 'mixed',
    ringProgram: defaultRing, feeCurrency: 'SOL-lamports', beneficiary: sourceAccount,
    assetMint: direction === 'sol' ? SOL_ASSET : PRIVATEPAY_USDC,
    destination: direction === 'sol' ? PRIVATEPAY_USDC : SOL_ASSET,
    maxOrderUnits, maxDailyUnits, maxTotalUnits, maxOrderFee, maxDailyFee, maxTotalFee,
    minRateNumerator, minRateDenominator, maxOrders: Number(maxOrders), validFrom,
    expiresAt: validFrom + Number(lifetimeHours) * 3_600_000,
  }))
}

export function delegationScope(mandate: PublicTradeMandate): MandateScope {
  return Object.freeze({ owner: mandate.owner, agent: mandate.agent, mandateId: mandate.mandateId,
    mandateDigest: bytesToHex(sha256(new TextEncoder().encode(canonicalJson(validatePublicMandate(mandate))))) })
}

export type SignedAgentTradeIntent = Readonly<{
  version: 1
  mode: 'public_trade'
  reference: string
  mandateId: string
  mandateDigest: string
  issuedAt: number
  expiresAt: number
  review: Readonly<Record<string, unknown>>
  signature: string
}>
export type PublicTradeSubmission = Readonly<{
  reference: string; mandateDigest: string; requestDigest: string; state: 'reserved' | 'claimed'; expiresAt: number; replay: boolean
}>
export type ClaimedPublicTradeIntent = Readonly<{
  reference: string; mandateDigest: string; requestDigest: string; claimExpiresAt: number; intent: SignedAgentTradeIntent
}>
export type PublicTradeSigningBoundary = Readonly<{
  reference: string; mandateDigest: string; requestDigest: string; replay: boolean
}>
export type VerifiedAgentTradeIntent = Readonly<{
  reference: string
  mandateId: string
  mandateDigest: string
  issuedAt: number
  expiresAt: number
  requestDigest: string
  order: ReturnType<typeof reviewedOrder>
}>
const agentIntentDomain = 'PrivateDAO Exchange agent trade intent v1'
const agentIntentKeys = ['version', 'mode', 'reference', 'mandateId', 'mandateDigest', 'issuedAt', 'expiresAt', 'review'] as const
const maxAgentIntentTtlMs = 30_000
const maxAgentIntentClockSkewMs = 5_000

function stableJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isSafeInteger(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  throw new Error('The agent trade intent contains unsupported data.')
}

export function agentTradeIntentSigningBytes(value: Omit<SignedAgentTradeIntent, 'signature'>): Uint8Array {
  exact(value, agentIntentKeys)
  return new TextEncoder().encode(`${agentIntentDomain}\n${stableJson(value)}`)
}

/** Verify the agent's bounded, short-lived proposal against the already owner-signed mandate. */
export function validateAgentTradeIntent(value: unknown, mandateInput: PublicTradeMandate, now = Date.now()): VerifiedAgentTradeIntent {
  exact(value, [...agentIntentKeys, 'signature'])
  const intent = value as SignedAgentTradeIntent
  const mandate = validatePublicMandate(mandateInput)
  const scope = delegationScope(mandate)
  if (intent.version !== 1 || intent.mode !== 'public_trade' || !validTradeReference(intent.reference) ||
      intent.mandateId !== mandate.mandateId || intent.mandateDigest !== scope.mandateDigest ||
      !Number.isSafeInteger(intent.issuedAt) || !Number.isSafeInteger(intent.expiresAt) ||
      !Number.isSafeInteger(now) || now < 0 || intent.issuedAt > now + maxAgentIntentClockSkewMs ||
      intent.issuedAt < now - maxAgentIntentTtlMs || intent.expiresAt <= now ||
      intent.expiresAt <= intent.issuedAt || intent.expiresAt - intent.issuedAt > maxAgentIntentTtlMs ||
      now < mandate.validFrom || now >= mandate.expiresAt) {
    throw new Error('The agent trade request is stale or does not match the active mandate.')
  }
  const unsigned = Object.fromEntries(agentIntentKeys.map(key => [key, (intent as unknown as Record<string, unknown>)[key]])) as Omit<SignedAgentTradeIntent, 'signature'>
  let signature: Uint8Array
  try { signature = decodeBase64(intent.signature, 88) }
  catch { throw new Error('The agent trade request signature is invalid.') }
  const message = agentTradeIntentSigningBytes(unsigned)
  if (signature.length !== 64 || !ed25519.verify(signature, message, bs58.decode(mandate.agent), { zip215: false })) {
    throw new Error('The agent trade request signature is invalid.')
  }
  const order = reviewedOrder(intent.review, mandate)
  return Object.freeze({ reference: intent.reference, mandateId: intent.mandateId, mandateDigest: intent.mandateDigest,
    issuedAt: intent.issuedAt, expiresAt: intent.expiresAt, requestDigest: bytesToHex(sha256(message)), order })
}

function canonicalJson(body: object) { return JSON.stringify(body, Object.keys(body).sort()) }

function scopeMatches(value: unknown, expected: MandateScope) {
  exact(value, scopeKeys)
  return scopeKeys.every(key => (value as MandateScope)[key] === expected[key])
}

export function publicTradeSigningBytes(kind: SignatureKind, body: PublicTradeMandate | MandateScope): Uint8Array {
  if (kind === 'revoke') exact(body, scopeKeys)
  else validatePublicMandate(body)
  return new TextEncoder().encode(`${signingDomain}\n${kind}\n${canonicalJson(body)}`)
}

function verifySignature(kind: SignatureKind, body: PublicTradeMandate | MandateScope, key: string, signature: unknown) {
  try {
    if (typeof signature === 'string') {
      const bytes = decodeBase64(signature, 88)
      if (bytes.length === 64 && encodeBase64(bytes) === signature &&
          ed25519.verify(bytes, publicTradeSigningBytes(kind, body), bs58.decode(key), { zip215: false })) return
    }
  } catch { /* Report signature verification without echoing untrusted data. */ }
  throw new Error(kind === 'source-binding' ? 'The dedicated source signature did not verify.' : 'The owner signature did not verify.')
}

function parsePrepared(value: unknown, expected: PublicTradeMandate, expectedSourceSignature?: string): PreparedDelegation {
  exact(value, ['mandate', 'sourceSignature'])
  const { mandate, sourceSignature } = value as PreparedDelegation
  const verified = validatePublicMandate(mandate)
  if (delegationScope(verified).mandateDigest !== delegationScope(expected).mandateDigest) throw new Error('Exchange changed the proposed mandate.')
  if (expectedSourceSignature !== undefined && sourceSignature !== expectedSourceSignature) throw new Error('Exchange changed the dedicated source proof.')
  verifySignature('source-binding', verified, verified.sourceAccount, sourceSignature)
  return Object.freeze({ mandate: Object.freeze(verified), sourceSignature })
}

function validateApproval(value: unknown): ApprovedDelegation {
  exact(value, ['mandate', 'sourceSignature', 'ownerSignature'])
  const { mandate, sourceSignature, ownerSignature } = value as ApprovedDelegation
  const verified = Object.freeze(validatePublicMandate(mandate))
  verifySignature('source-binding', verified, verified.sourceAccount, sourceSignature)
  verifySignature('mandate', verified, verified.owner, ownerSignature)
  return Object.freeze({ mandate: verified, sourceSignature, ownerSignature })
}

async function signWalletMessage(kind: SignatureKind, body: PublicTradeMandate | MandateScope, address: string, context: SignContext) {
  const message = publicTradeSigningBytes(kind, body)
  context.signal.throwIfAborted()
  const localSigner = context.localSigners?.().find(candidate => candidate.address === address)
  if (localSigner) {
    let signature: Uint8Array
    try { signature = await localSigner.signMessage(message.slice()) }
    catch (error) {
      if (error instanceof Error && /unlock this pdao wallet/i.test(error.message)) throw error
      throw new Error('Local wallet signing was cancelled or the selected wallet could not sign.')
    }
    context.signal.throwIfAborted()
    const current = context.localSigners?.().find(candidate => candidate.address === address)
    if (!current || current.id !== localSigner.id) throw new Error('The local wallet changed. Review the mandate again.')
    if (!(signature instanceof Uint8Array) || signature.length !== 64) throw new Error('The local wallet returned an invalid signature.')
    const encoded = encodeBase64(signature)
    verifySignature(kind, body, address, encoded)
    return encoded
  }
  const signer = ownerSigner(context.wallets(), address)
  const account = signer?.wallet.accounts.find(a => supportsOwnerMessage(a, address))
  const feature = (signer?.wallet.features as Partial<SolanaSignMessageFeature> | undefined)?.[SolanaSignMessage]
  if (!signer || !account || !feature) throw new Error(`Connect ${kind === 'source-binding' ? 'the dedicated trading wallet' : 'the owner wallet'} with Solana message signing.`)
  const results = await feature.signMessage({ account, message: message.slice() }).catch(() => {
    throw new Error('Signing was cancelled or the selected wallet could not sign.')
  })
  context.signal.throwIfAborted()
  const current = ownerSigner(context.wallets(), address)
  if (current?.id !== signer.id || current.wallet !== signer.wallet) throw new Error('The selected wallet changed. Review the mandate again.')
  const result = results?.[0]
  if (results?.length !== 1 || !(result?.signedMessage instanceof Uint8Array) || result.signedMessage.length !== message.length ||
      !message.every((byte, i) => byte === result.signedMessage[i]) || !(result.signature instanceof Uint8Array) ||
      result.signature.length !== 64 || (result.signatureType !== undefined && result.signatureType !== 'ed25519')) {
    throw new Error('The wallet returned a different message or signature format.')
  }
  const signature = encodeBase64(result.signature)
  verifySignature(kind, body, address, signature)
  return signature
}

async function signOwner(kind: 'mandate' | 'revoke', body: PublicTradeMandate | MandateScope, context: SignContext) {
  return signWalletMessage(kind, body, body.owner, context)
}

export async function signDelegationSourceBinding(mandate: PublicTradeMandate, context: SignContext) {
  const checked = Object.freeze(validatePublicMandate(mandate))
  requireUnexpired(checked)
  return signWalletMessage('source-binding', checked, checked.sourceAccount, context)
}

function requireUnexpired({ expiresAt }: PublicTradeMandate) {
  if (Date.now() >= expiresAt) throw new Error('This mandate expired. Review a fresh mandate.')
}

export async function approveDelegation(prepared: PreparedDelegation, context: SignContext): Promise<ApprovedDelegation> {
  const { mandate, sourceSignature } = parsePrepared(prepared, prepared.mandate)
  requireUnexpired(mandate)
  const ownerSignature = await signOwner('mandate', mandate, context)
  requireUnexpired(mandate)
  return Object.freeze({ mandate, sourceSignature, ownerSignature })
}

export async function signDelegationRevocation(approval: ApprovedDelegation, context: SignContext): Promise<Revocation> {
  const scope = delegationScope(validateApproval(approval).mandate)
  return Object.freeze({ scope, ownerSignature: await signOwner('revoke', scope, context) })
}

async function json(response: Response) {
  if (!response.body || !response.headers.get('content-type')?.split(';')[0].trim().match(/^application\/json$/i)) throw new Error(capabilityUnavailable)
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let bytes = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      bytes += next.value.length
      if (bytes > maxResponseBytes) throw new Error(capabilityUnavailable)
      text += decoder.decode(next.value, { stream: true })
    }
    return JSON.parse(text + decoder.decode()) as unknown
  } finally {
    void reader.cancel().catch(() => {})
  }
}

function errorCode(value: unknown) {
  try {
    exact(value, ['executable', 'error'])
    const { executable, error } = value as { executable: unknown; error: unknown }
    if (executable === false && typeof error === 'string') return error
  } catch { /* Some unprovisioned deployments return a generic route error. */ }
}

function checkState(value: unknown, expected: MandateScope): DelegationState {
  const { mode, executable, state, scope } = value as { mode: unknown; executable: unknown; state: DelegationState; scope: unknown }
  if (mode === 'public_trade' && executable === true && mandateStates.includes(state) && scopeMatches(scope, expected)) return state
  throw new Error('Exchange did not confirm the requested mandate scope.')
}

function checkRecordedState(value: unknown, expected: MandateScope) {
  const { mode, executable, reason, state, scope } = value as {
    mode: unknown; executable: unknown; reason: unknown; state: DelegationState; scope: unknown
  }
  const available = executable === true && reason === null
  const disabled = executable === false && reason === 'BOT_TRADE_NOT_CONFIGURED'
  if (mode === 'public_trade' && (available || disabled) && mandateStates.includes(state) && scopeMatches(scope, expected)) {
    return { state, executable, reason } as const
  }
  throw new Error('Exchange did not confirm the requested mandate scope.')
}

function parseCapability(value: unknown): DelegationCapability {
  exact(value, ['mode', 'executable', 'venues', 'network', 'reason', 'signingDomain', 'strategies'])
  const { mode, executable, venues, network, reason } = value as Record<string, unknown>
  const offered = (value as Record<string, unknown>).strategies
  if (mode !== 'public_trade' || network !== 'solana-mainnet' || !Array.isArray(venues) || venues.length !== 1 || venues[0] !== 'jupiter' ||
      (value as Record<string, unknown>).signingDomain !== signingDomain || !Array.isArray(offered) ||
      !offered.length || offered.length > strategies.length || !offered.every(knownStrategy) || new Set(offered).size !== offered.length ||
      !((executable === true && reason === null) || (executable === false && reason === 'BOT_TRADE_NOT_CONFIGURED'))) {
    throw new Error(capabilityUnavailable)
  }
  return value as DelegationCapability
}

const receiptStates = ['reserved', 'signing', 'expired', 'revoked', 'not_submitted', 'outcome_unknown', 'submitted', 'finalized', 'failed'] as const
export type TradeReceiptState = typeof receiptStates[number]
export type OriginalTradeReference = Readonly<{ reference: string; requestDigest?: string; signature?: string }>
export const validTradeReference = (value: string) => /^[A-Za-z0-9_-]{1,64}$/.test(value)
const invalidReceipt = 'Exchange returned inconsistent receipt details. Check the original reference again.'

function receiptObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(invalidReceipt)
  return value as Record<string, unknown>
}
function receiptUnits(value: unknown) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) >= 1n << 64n) throw new Error(invalidReceipt)
  return value
}
function basisPoints(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) throw new Error(invalidReceipt)
  return value
}
function validTradeSignature(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value)) return false
  return bs58.decode(value).length === 64
}

function reviewedOrder(value: unknown, mandate: PublicTradeMandate) {
  const r = receiptObject(value)
  if (r.network !== mandate.network || r.venue !== mandate.venue || r.router !== 'metis' || r.strategy !== mandate.strategy ||
      r.beneficiary !== mandate.beneficiary || r.assetMint !== mandate.assetMint || r.destination !== mandate.destination) {
    throw new Error('Exchange returned a trade outside the saved mandate.')
  }
  const inputSol = mandate.assetMint === SOL_ASSET
  const review = parseTradePriceReview({
    inputMint: mandate.assetMint, outputMint: mandate.destination, inputDecimals: inputSol ? 9 : 6, outputDecimals: inputSol ? 6 : 9,
    inputLabel: delegationAsset(mandate.assetMint), outputLabel: delegationAsset(mandate.destination),
    inputUnits: r.inputUnits, expectedOutputUnits: r.quotedOutputUnits, minimumOutputUnits: r.minimumOutputUnits,
  })
  if (!review) throw new Error(invalidReceipt)
  const maxNetworkFee = receiptUnits(r.maxNetworkFeeLamports), maxRent = receiptUnits(r.maxRentLamports)
  const feeCap = BigInt(maxNetworkFee) + BigInt(maxRent)
  const requestMinimum = r.requestMinOutputUnits === undefined ? null : receiptUnits(r.requestMinOutputUnits)
  const slippageBps = r.slippageBps === undefined ? null : basisPoints(r.slippageBps)
  const feeBps = basisPoints(r.platformFeeBps), feeMint = r.platformFeeMint
  if (feeBps !== PDAO_JUPITER_FEE_BPS || feeMint !== mandate.destination ||
      feeCap > BigInt(mandate.maxOrderFee) || BigInt(review.inputUnits) + (inputSol ? feeCap : 0n) > BigInt(mandate.maxOrderUnits) ||
      BigInt(requestMinimum ?? review.minimumOutputUnits) * BigInt(mandate.minRateDenominator) < BigInt(review.inputUnits) * BigInt(mandate.minRateNumerator) ||
      (requestMinimum !== null && BigInt(requestMinimum) > BigInt(review.minimumOutputUnits))) throw new Error(invalidReceipt)
  const feeAsset = feeMint === SOL_MINT ? 'SOL' : feeMint === PRIVATEPAY_USDC ? 'USDC' : null
  return { review, requestMinimum, slippageBps, maxNetworkFee, maxRent, feeBps, feeAsset }
}

function settledOrder(value: unknown, state: 'finalized' | 'failed', order: ReturnType<typeof reviewedOrder>) {
  const o = receiptObject(value)
  const spent = receiptUnits(o.spentUnits), net = receiptUnits(o.receivedUnits)
  const networkFee = receiptUnits(o.networkFeeLamports), rent = receiptUnits(o.rentLamports)
  const gross = o.grossReceivedUnits === undefined ? null : receiptUnits(o.grossReceivedUnits)
  const outputFee = o.outputFeeUnits === undefined ? null : receiptUnits(o.outputFeeUnits)
  const { effectiveAt, slot } = o
  if (o.state !== state || typeof effectiveAt !== 'number' || !Number.isSafeInteger(effectiveAt) || effectiveAt < 0 || effectiveAt > 8.64e15 ||
      (slot !== undefined && (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0)) ||
      BigInt(networkFee) + BigInt(rent) !== BigInt(receiptUnits(o.feeLamports)) ||
      BigInt(networkFee) > BigInt(order.maxNetworkFee) || BigInt(rent) > BigInt(order.maxRent)) throw new Error(invalidReceipt)
  if (state === 'failed') {
    if (spent !== '0' || net !== '0' || rent !== '0' || gross !== null || outputFee !== null) throw new Error(invalidReceipt)
  } else if (spent !== order.review.inputUnits || BigInt(net) < BigInt(order.review.minimumOutputUnits) ||
      (gross === null) !== (outputFee === null) || (gross !== null && outputFee !== null &&
        (BigInt(net) + BigInt(outputFee) !== BigInt(gross) || BigInt(outputFee) > BigInt(gross) * BigInt(order.feeBps) / 10_000n ||
          (outputFee !== '0' && order.feeAsset !== order.review.outputLabel)))) throw new Error(invalidReceipt)
  return { effectiveAt, slot, spent, net, gross, outputFee, rent, networkFee }
}

function parseReceipt(value: unknown, mandate: PublicTradeMandate, original: OriginalTradeReference) {
  const r = receiptObject(value)
  if (r.mode !== 'public_trade' || r.reference !== original.reference || r.mandateDigest !== delegationScope(mandate).mandateDigest ||
      typeof r.requestDigest !== 'string' || !/^[0-9a-f]{64}$/.test(r.requestDigest) ||
      (original.requestDigest !== undefined && original.requestDigest !== r.requestDigest) ||
      (original.signature !== undefined && original.signature !== r.signature)) {
    throw new Error('Exchange could not verify the original mandate and trade reference.')
  }
  const state = receiptStates.find(s => s === r.state)
  if (!state) throw new Error(invalidReceipt)
  const signed = ['submitted', 'outcome_unknown', 'finalized', 'failed'].includes(state)
  if (signed ? !validTradeSignature(r.signature) || r.review == null : r.signature !== null || r.review !== null) throw new Error(invalidReceipt)
  const order = signed ? reviewedOrder(r.review, mandate) : null
  const settled = state === 'finalized' || state === 'failed'
  if (!settled && r.outcome !== null) throw new Error(invalidReceipt)
  const outcome = settled && order ? settledOrder(r.outcome, state, order) : null
  const prices = order ? tradePriceSummary(order.review, state === 'finalized' && outcome ?
    { ...order.review, inputUnits: outcome.spent, outputUnits: outcome.net } : null) : null
  return { state, reference: original.reference, requestDigest: r.requestDigest, signature: signed ? r.signature as string : null, order, outcome, prices }
}
export type DelegatedTradeReceipt = ReturnType<typeof parseReceipt>

export function createDelegatedTradingClient(fetcher: typeof fetch = fetch) {
  async function request(action: 'capabilities' | 'prepare' | 'install' | 'status' | 'revoke' | 'receipt' | 'submit' | 'next' | 'begin', signal: AbortSignal, body?: object) {
    signal.throwIfAborted()
    const response = await fetcher(`${route}/${action}`, {
      method: body ? 'POST' : 'GET', headers: body ? { accept: 'application/json', 'content-type': 'application/json' } : { accept: 'application/json' },
      body: body && JSON.stringify(body), credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    })
    signal.throwIfAborted()
    if (!response.ok) {
      const code = errorCode(await json(response).catch(() => undefined))
      const message = code === 'BOT_TRADE_BINDING_UNAVAILABLE' ? 'Agent Exchange has no provisioned binding for these owner, agent and source accounts.'
        : capabilityUnavailable
      throw new DelegationError(message, response.status, code)
    }
    const data = await json(response)
    signal.throwIfAborted()
    return data
  }
  return {
    async capabilities(signal: AbortSignal): Promise<DelegationAvailability> {
      try {
        const capability = parseCapability(await request('capabilities', signal))
        return capability.executable ? { state: 'available', executable: true, strategies: Object.freeze([...capability.strategies]) } : { state: 'unavailable' }
      } catch {
        signal.throwIfAborted()
        return { state: 'unavailable' }
      }
    },
    async prepare(mandate: PublicTradeMandate, sourceSignature: string, signal: AbortSignal) {
      const m = Object.freeze(validatePublicMandate(mandate))
      requireUnexpired(m)
      verifySignature('source-binding', m, m.sourceAccount, sourceSignature)
      return parsePrepared(await request('prepare', signal, { mandate: m, sourceSignature }), m, sourceSignature)
    },
    async install(approval: ApprovedDelegation, signal: AbortSignal) {
      const checked = validateApproval(approval)
      requireUnexpired(checked.mandate)
      const data = await request('install', signal, checked)
      exact(data, ['mode', 'executable', 'state', 'scope', 'replay'])
      if (typeof (data as { replay?: unknown }).replay !== 'boolean') throw new Error('Invalid Exchange installation response.')
      return checkState(data, delegationScope(checked.mandate))
    },
    async submit(approval: ApprovedDelegation, intent: SignedAgentTradeIntent, signal: AbortSignal): Promise<PublicTradeSubmission> {
      const checked = validateApproval(approval)
      const verified = validateAgentTradeIntent(intent, checked.mandate)
      const data = await request('submit', signal, { mandateEnvelope: checked, intent })
      exact(data, ['mode', 'state', 'reference', 'mandateDigest', 'requestDigest', 'expiresAt', 'replay'])
      const row = data as Record<string, unknown>
      if (row.mode !== 'public_trade' || !['reserved', 'claimed'].includes(String(row.state)) ||
          row.reference !== verified.reference || row.mandateDigest !== verified.mandateDigest || row.requestDigest !== verified.requestDigest ||
          row.expiresAt !== verified.expiresAt || typeof row.replay !== 'boolean')
        throw new Error('Agent Exchange did not confirm this signed trade request.')
      return Object.freeze({ reference: verified.reference, mandateDigest: verified.mandateDigest,
        requestDigest: verified.requestDigest, state: row.state as PublicTradeSubmission['state'], expiresAt: verified.expiresAt, replay: row.replay })
    },
    async next(approval: ApprovedDelegation, installationId: string, signal: AbortSignal): Promise<ClaimedPublicTradeIntent | null> {
      const checked = validateApproval(approval)
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(installationId)) throw new Error('The local executor installation ID is invalid.')
      const data = await request('next', signal, { mandateEnvelope: checked, installationId })
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Agent Exchange returned an invalid local trade response.')
      const row = data as Record<string, unknown>
      if (row.mode === 'public_trade' && row.state === 'empty') {
        exact(row, ['mode', 'state', 'mandateDigest', 'asOf'])
        if (row.mandateDigest !== delegationScope(checked.mandate).mandateDigest ||
            !Number.isSafeInteger(row.asOf) || (row.asOf as number) < 0 || (row.asOf as number) > 8_640_000_000_000_000)
          throw new Error('Agent Exchange returned an invalid empty queue response.')
        return null
      }
      exact(row, ['mode', 'state', 'reference', 'mandateDigest', 'requestDigest', 'claimExpiresAt', 'intent'])
      if (row.mode !== 'public_trade' || row.state !== 'claimed' || typeof row.claimExpiresAt !== 'string')
        throw new Error('Agent Exchange returned an invalid claimed trade request.')
      const verified = validateAgentTradeIntent(row.intent, checked.mandate)
      const claimExpiresAt = Date.parse(row.claimExpiresAt)
      if (row.reference !== verified.reference || row.mandateDigest !== verified.mandateDigest ||
          row.requestDigest !== verified.requestDigest || !Number.isSafeInteger(claimExpiresAt) || claimExpiresAt <= Date.now())
        throw new Error('The claimed agent trade request does not match its signed mandate.')
      return Object.freeze({ reference: verified.reference, mandateDigest: verified.mandateDigest,
        requestDigest: verified.requestDigest, claimExpiresAt, intent: row.intent as SignedAgentTradeIntent })
    },
    async begin(approval: ApprovedDelegation, claimed: ClaimedPublicTradeIntent, installationId: string, signal: AbortSignal): Promise<PublicTradeSigningBoundary> {
      const checked = validateApproval(approval)
      const verified = validateAgentTradeIntent(claimed.intent, checked.mandate)
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(installationId) || claimed.reference !== verified.reference ||
          claimed.mandateDigest !== verified.mandateDigest || claimed.requestDigest !== verified.requestDigest ||
          claimed.claimExpiresAt <= Date.now()) throw new Error('The local trade claim is stale or does not match its signed request.')
      const data = await request('begin', signal, { mandateEnvelope: checked, reference: verified.reference,
        requestDigest: verified.requestDigest, installationId })
      exact(data, ['mode', 'state', 'reference', 'mandateDigest', 'requestDigest', 'replay'])
      const row = data as Record<string, unknown>
      if (row.mode !== 'public_trade' || row.state !== 'signing' || row.reference !== verified.reference ||
          row.mandateDigest !== verified.mandateDigest || row.requestDigest !== verified.requestDigest || typeof row.replay !== 'boolean')
        throw new Error('Agent Exchange did not confirm the local signing boundary.')
      return Object.freeze({ reference: verified.reference, mandateDigest: verified.mandateDigest,
        requestDigest: verified.requestDigest, replay: row.replay })
    },
    async status(approval: ApprovedDelegation, signal: AbortSignal): Promise<DelegationStatus | 'not-found'> {
      const checked = validateApproval(approval)
      let data: unknown
      try { data = await request('status', signal, { mandateEnvelope: checked }) }
      catch (error) {
        if (error instanceof DelegationError && error.status === 404 && error.code === 'SPR_UNKNOWN_MANDATE') return 'not-found'
        throw error
      }
      exact(data, ['mode', 'executable', 'reason', 'state', 'scope', 'asOf', 'orders', 'totalUnits', 'totalFee', 'dailyUnits', 'dailyFee'])
      const { state, executable, reason } = checkRecordedState(data, delegationScope(checked.mandate))
      const { asOf, orders, totalUnits, totalFee, dailyUnits, dailyFee } = data as DelegationStatus
      const m = checked.mandate
      if (!Number.isSafeInteger(asOf) || asOf < 0 || asOf > 8_640_000_000_000_000 ||
          !Number.isSafeInteger(orders) || orders < 0 || orders > m.maxOrders ||
          ![totalUnits, totalFee, dailyUnits, dailyFee].every(n => typeof n === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(n)) ||
          BigInt(totalUnits) > BigInt(m.maxTotalUnits) || BigInt(totalFee) > BigInt(m.maxTotalFee) ||
          BigInt(dailyUnits) > BigInt(m.maxDailyUnits) || BigInt(dailyUnits) > BigInt(totalUnits) ||
          BigInt(dailyFee) > BigInt(m.maxDailyFee) || BigInt(dailyFee) > BigInt(totalFee) ||
          (state !== 'revoked' && state !== (asOf >= m.expiresAt ? 'expired' : asOf < m.validFrom ? 'scheduled' : 'active'))) {
        throw new Error('Invalid Exchange mandate status.')
      }
      return Object.freeze({ state, executable, reason, asOf, orders, totalUnits, totalFee, dailyUnits, dailyFee })
    },
    async receipt(approval: ApprovedDelegation, original: OriginalTradeReference, signal: AbortSignal): Promise<DelegatedTradeReceipt> {
      const checked = validateApproval(approval)
      if (!validTradeReference(original.reference)) throw new Error('Enter the original Exchange trade reference.')
      let data: unknown
      try { data = await request('receipt', signal, { mandateEnvelope: checked, reference: original.reference }) }
      catch (error) {
        signal.throwIfAborted()
        if (error instanceof DelegationError) {
          if (error.status === 404 && error.code === 'SPR_NOT_RESERVED') throw new Error('No trade receipt was found for this mandate and reference.')
          if (error.status === 403) throw new Error('Exchange did not accept the saved mandate signatures.')
          if (error.status === 404 && error.code === 'SPR_UNKNOWN_MANDATE') throw new Error('Exchange could not find the saved mandate.')
        }
        throw new Error('Receipt lookup unavailable. Check the same reference again.')
      }
      return parseReceipt(data, checked.mandate, original)
    },
    async revoke(approval: ApprovedDelegation, revocation: Revocation, signal: AbortSignal) {
      const expected = delegationScope(validateApproval(approval).mandate)
      exact(revocation, ['scope', 'ownerSignature'])
      if (!scopeMatches(revocation.scope, expected)) throw new Error('The revocation applies to a different mandate.')
      verifySignature('revoke', expected, expected.owner, revocation.ownerSignature)
      const data = await request('revoke', signal, { scope: expected, ownerSignature: revocation.ownerSignature })
      exact(data, ['mode', 'executable', 'reason', 'state', 'scope', 'asOf', 'orders', 'totalUnits', 'totalFee', 'dailyUnits', 'dailyFee', 'replay'])
      const recorded = checkRecordedState(data, expected)
      if (typeof (data as { replay?: unknown }).replay !== 'boolean' || recorded.state !== 'revoked') {
        throw new Error('Exchange did not confirm revocation.')
      }
    },
  }
}

function approvalPrefix(accountScope: string) { return `pdao-public-trade-v2:${encodeURIComponent(accountScope)}:` }

export function readDelegationApprovals(storage: Storage, accountScope: string): ApprovedDelegation[] {
  const prefix = approvalPrefix(accountScope)
  const approvals: ApprovedDelegation[] = []
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)
    if (!key?.startsWith(prefix)) continue
    try {
      const body = storage.getItem(key)
      if (!body || body.length > maxResponseBytes) continue
      const proof = validateApproval(JSON.parse(body))
      if (key === prefix + delegationScope(proof.mandate).mandateDigest) approvals.push(proof)
    } catch { /* An unreadable item grants no authority. Other approvals remain accessible. */ }
  }
  return approvals.sort((a, b) => b.mandate.validFrom - a.mandate.validFrom)
}

export function saveDelegationApproval(storage: Storage, accountScope: string, approval: ApprovedDelegation) {
  const proof = validateApproval(approval)
  const key = approvalPrefix(accountScope) + delegationScope(proof.mandate).mandateDigest
  const body = JSON.stringify(proof)
  storage.setItem(key, body)
  if (storage.getItem(key) !== body) throw new Error('The approval could not be saved before activation.')
}

export function delegationAsset(mint: string) { return mint === SOL_ASSET ? 'SOL' : 'USDC' }
