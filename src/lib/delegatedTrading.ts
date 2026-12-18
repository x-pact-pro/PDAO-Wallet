import { ed25519 } from '@noble/curves/ed25519'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { SolanaSignMessage, type SolanaSignMessageFeature } from '@solana/wallet-standard-features'
import bs58 from 'bs58'
import type { ConnectedExternalWallet } from './externalWallets'
import { delegationDraftFromAmounts as convertDelegationDraftFromAmounts, type DelegationAmountInputs } from './delegationAmounts'
import { parseTradePriceReview, tradePriceSummary } from './executionPrice'
import { SOL_MINT } from './jupiterOrder'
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
  state: DelegationState; asOf: number; orders: number; totalUnits: string; totalFee: string; dailyUnits: string; dailyFee: string
}>
type DelegationCapability = Readonly<{
  mode: 'public_trade'; network: 'solana-mainnet'; venues: readonly ['jupiter'];
  signingDomain: typeof signingDomain; strategies: readonly TradeStrategy[]
} & ({ executable: true; reason: null } | { executable: false; reason: 'BOT_TRADE_NOT_CONFIGURED' })>
export type DelegationAvailability =
  | Readonly<{ state: 'available'; strategies: readonly TradeStrategy[] }>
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
type SignContext = { wallets: () => readonly ConnectedExternalWallet[]; signal: AbortSignal }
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
  if ((feeBps === 0 ? feeMint !== null : feeMint !== SOL_MINT && feeMint !== PRIVATEPAY_USDC) ||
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
  async function request(action: 'capabilities' | 'prepare' | 'install' | 'status' | 'revoke' | 'receipt', signal: AbortSignal, body?: object) {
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
        return capability.executable ? { state: 'available', strategies: Object.freeze([...capability.strategies]) } : { state: 'unavailable' }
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
    async status(approval: ApprovedDelegation, signal: AbortSignal): Promise<DelegationStatus | 'not-found'> {
      const checked = validateApproval(approval)
      let data: unknown
      try { data = await request('status', signal, { mandateEnvelope: checked }) }
      catch (error) {
        if (error instanceof DelegationError && error.status === 404 && error.code === 'SPR_UNKNOWN_MANDATE') return 'not-found'
        throw error
      }
      exact(data, ['mode', 'executable', 'state', 'scope', 'asOf', 'orders', 'totalUnits', 'totalFee', 'dailyUnits', 'dailyFee'])
      const state = checkState(data, delegationScope(checked.mandate))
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
      return Object.freeze({ state, asOf, orders, totalUnits, totalFee, dailyUnits, dailyFee })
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
      exact(data, ['mode', 'executable', 'state', 'scope', 'replay'])
      if (typeof (data as { replay?: unknown }).replay !== 'boolean' || checkState(data, expected) !== 'revoked') {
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
