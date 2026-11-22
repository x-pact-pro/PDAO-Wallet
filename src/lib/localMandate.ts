import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { ed25519 } from '@noble/curves/ed25519'
import { SolanaSignMessage, type SolanaSignMessageFeature } from '@solana/wallet-standard-features'
import bs58 from 'bs58'
import type { ConnectedExternalWallet } from './externalWallets'
import { decodeBase64, encodeBase64 } from './privatepay'
import { canonicalMandateBytes, exact, sprSigningBytes, validateMandate } from './spr-bot-wire.mjs'

type CommonTerms = Readonly<{
  owner: string; agent: string; sourceAccount: string; mandateId: string
  network: 'solana-mainnet'; ringProgram: string; assetMint: string; destination: string
  feeCurrency: 'SOL-lamports'; maxOrderUnits: string; maxDailyUnits: string; maxTotalUnits: string
  maxOrderFee: string; maxDailyFee: string; maxTotalFee: string; maxOrders: number
  validFrom: number; expiresAt: number
}>
export type LocalMandate = CommonTerms & (
  | Readonly<{ action: 'private_transfer'; venue: 'default-ring'; privacy: 'private_only' | 'mixed' }>
  | Readonly<{ action: 'unshield'; venue: 'default-ring'; privacy: 'mixed' }>
  | Readonly<{ action: 'trade'; venue: 'jupiter' | 'pump'; privacy: 'mixed'; beneficiary: string; minRateNumerator: string; minRateDenominator: string }>
)
export type SourceMandate = Readonly<{ mandate: LocalMandate; sourceSignature: string }>
export type ApprovedMandate = SourceMandate & Readonly<{ ownerSignature: string }>
export type PrivacyMode = 'public_only' | 'private_only' | 'mixed'
export type MandateScope = Readonly<{ owner: string; agent: string; mandateId: string; mandateDigest: string }>
export type SignedRevocation = Readonly<{ scope: MandateScope; ownerSignature: string }>
type ConnectedSolana = Extract<ConnectedExternalWallet, { chain: 'solana' }>
type SigningContext = {
  wallets: () => readonly ConnectedExternalWallet[]
  mode: () => PrivacyMode
  signal: AbortSignal
}
export const MAX_MANDATE_BYTES = 16_384

export function requirePrivacyMode(m: LocalMandate, mode: PrivacyMode) {
  if (mode === 'mixed') return
  if (mode === 'public_only') {
    if (m.action === 'trade' && m.privacy === 'mixed') return
    throw new Error('Public only permits public trades. This mandate authorizes a ring transfer or withdrawal.')
  }
  if (mode === 'private_only') {
    if (m.action === 'private_transfer' && m.privacy === 'private_only') return
    throw new Error('Private only requires a private transfer signed with Private only privacy.')
  }
  throw new Error('Select a supported bot privacy mode before reviewing a mandate.')
}

function checkSignature(kind: 'source-binding' | 'mandate' | 'revoke', body: LocalMandate | MandateScope, key: string, signature: unknown) {
  const message = sprSigningBytes(kind, body)
  const label = kind === 'source-binding' ? 'Dedicated source' : kind === 'revoke' ? 'Owner revocation' : 'Owner approval'
  try {
    const bytes = typeof signature === 'string' && decodeBase64(signature, 88)
    if (bytes && bytes.length === 64 && ed25519.verify(bytes, message, bs58.decode(key), { zip215: false })) return
  } catch { /* Invalid encoding is a verification failure. */ }
  throw new Error(`${label} signature does not verify for these terms.`)
}

function checkSource(request: SourceMandate) {
  checkSignature('source-binding', request.mandate, request.mandate.sourceAccount, request.sourceSignature)
}

function checkApproved(request: ApprovedMandate) {
  exact(request, ['mandate', 'sourceSignature', 'ownerSignature'])
  checkSource(request)
  checkSignature('mandate', request.mandate, request.mandate.owner, request.ownerSignature)
}

function parseEnvelope(text: string, body: 'scope' | 'mandate', keys: string[]) {
  if (!text || new TextEncoder().encode(text).length > MAX_MANDATE_BYTES) throw new Error('Choose a JSON file of 16 KiB or less.')
  try {
    const envelope = JSON.parse(text)
    exact(envelope, keys)
    // All supported bodies are flat. JSON.parse alone silently accepts repeated fields and rounded fractions.
    let members = 0
    for (const [, colon, number] of text.matchAll(/"(?:\\.|[^"\\])*"\s*(:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g)) {
      if (colon) members++
      if (number && !/^(?:0|[1-9]\d*)$/.test(number)) throw new Error()
    }
    if (members !== keys.length + Object.keys(envelope[body]).length) throw new Error()
    Object.freeze(envelope[body])
    return Object.freeze(envelope)
  } catch {
    throw new Error(`Expected a JSON file with exactly ${keys.join(', ')} and unique fields.`)
  }
}

function checkExpiry(m: LocalMandate) {
  if (Date.now() >= m.expiresAt) throw new Error('This mandate has expired. Import a new source-signed request.')
}

export function readSourceMandate(text: string, mode: PrivacyMode): SourceMandate {
  const request = parseEnvelope(text, 'mandate', ['mandate', 'sourceSignature']) as SourceMandate
  try { validateMandate(request.mandate) } catch { throw new Error('The mandate contains unsupported or invalid authorization terms.') }
  checkSource(request)
  requirePrivacyMode(request.mandate, mode)
  checkExpiry(request.mandate)
  return request
}

export function readApprovedMandate(text: string): ApprovedMandate {
  const envelope = parseEnvelope(text, 'mandate', ['mandate', 'ownerSignature', 'sourceSignature']) as ApprovedMandate
  checkApproved(envelope)
  return envelope
}

export function mandateScope(m: LocalMandate): MandateScope {
  return Object.freeze({ owner: m.owner, agent: m.agent, mandateId: m.mandateId,
    mandateDigest: bytesToHex(sha256(canonicalMandateBytes(m))) })
}

function checkRevocation(approved: ApprovedMandate, revoke: SignedRevocation) {
  checkApproved(approved)
  exact(revoke, ['scope', 'ownerSignature'])
  checkSignature('revoke', revoke.scope, approved.mandate.owner, revoke.ownerSignature)
  const expected = mandateScope(approved.mandate)
  if (revoke.scope.owner !== expected.owner || revoke.scope.agent !== expected.agent ||
      revoke.scope.mandateId !== expected.mandateId || revoke.scope.mandateDigest !== expected.mandateDigest) {
    throw new Error('The signed revocation applies to a different mandate.')
  }
}

export function readSignedRevocation(text: string, approved: ApprovedMandate): SignedRevocation {
  const revoke = parseEnvelope(text, 'scope', ['scope', 'ownerSignature']) as SignedRevocation
  checkRevocation(approved, revoke)
  return revoke
}

export function verifyMandateExport(envelope: ApprovedMandate, mode: PrivacyMode) {
  checkApproved(envelope)
  requirePrivacyMode(envelope.mandate, mode)
  checkExpiry(envelope.mandate)
  return JSON.stringify(envelope, null, 2)
}

export function verifyRevocationExport(approved: ApprovedMandate, revoke: SignedRevocation) {
  checkRevocation(approved, revoke)
  return JSON.stringify(revoke, null, 2)
}

export function supportsOwnerMessage(account: ConnectedSolana['account'], owner: string) {
  return account.address === owner && account.publicKey?.length === 32 && bs58.encode(Uint8Array.from(account.publicKey)) === owner &&
    account.chains.includes('solana:mainnet') && account.features.includes(SolanaSignMessage)
}

function signingAccount(connection: ConnectedSolana, owner: string) {
  if (connection.address !== owner || !supportsOwnerMessage(connection.account, owner) ||
      (connection.solanaChain && connection.solanaChain !== 'solana:mainnet') || !connection.wallet.chains.includes('solana:mainnet')) return
  const account = connection.wallet.accounts.find(a => supportsOwnerMessage(a, owner))
  const feature = (connection.wallet.features as Partial<SolanaSignMessageFeature>)[SolanaSignMessage]
  if (account && typeof feature?.signMessage === 'function') return { account, feature }
}

export function ownerSigner(wallets: readonly ConnectedExternalWallet[], owner: string): ConnectedSolana | undefined {
  return wallets.find((w): w is ConnectedSolana => w.chain === 'solana' && !!signingAccount(w, owner))
}

async function signOwner(message: Uint8Array, owner: string, context: SigningContext) {
  const { wallets, signal } = context
  signal.throwIfAborted()
  const startingMode = context.mode()
  const signer = ownerSigner(wallets(), owner)
  const target = signer && signingAccount(signer, owner)
  if (!signer || !target) throw new Error('Connect the owner’s Solana mainnet wallet with message signing in Wallets.')
  const results = await target.feature.signMessage({ account: target.account, message: message.slice() })
  signal.throwIfAborted()
  const current = ownerSigner(wallets(), owner)
  if (context.mode() !== startingMode || !current || current.wallet !== signer.wallet || current.id !== signer.id) {
    throw new Error('The policy mode or connected owner changed. Review the file again.')
  }
  const result = results?.[0]
  if (results?.length !== 1 || !result || !(result.signedMessage instanceof Uint8Array) ||
      result.signedMessage.length !== message.length || !message.every((v, i) => result.signedMessage[i] === v) ||
      !(result.signature instanceof Uint8Array) || result.signature.length !== 64 ||
      (result.signatureType !== undefined && result.signatureType !== 'ed25519')) {
    throw new Error('The wallet returned a different message or an invalid signature.')
  }
  return encodeBase64(result.signature)
}

export async function approveLocalMandate(request: SourceMandate, context: SigningContext): Promise<ApprovedMandate> {
  exact(request, ['mandate', 'sourceSignature'])
  checkSource(request)
  requirePrivacyMode(request.mandate, context.mode())
  checkExpiry(request.mandate)
  const ownerSignature = await signOwner(sprSigningBytes('mandate', request.mandate), request.mandate.owner, context)
  const envelope = Object.freeze({ ...request, ownerSignature })
  verifyMandateExport(envelope, context.mode())
  return envelope
}

export async function revokeLocalMandate(approved: ApprovedMandate, context: SigningContext): Promise<SignedRevocation> {
  checkApproved(approved)
  const scope = mandateScope(approved.mandate)
  const ownerSignature = await signOwner(sprSigningBytes('revoke', scope), scope.owner, context)
  const revoke = Object.freeze({ scope, ownerSignature })
  verifyRevocationExport(approved, revoke)
  return revoke
}
