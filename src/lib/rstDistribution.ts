import { verifyAsync } from '@noble/ed25519'
import { SolanaSignMessage, type SolanaSignMessageFeature } from '@solana/wallet-standard-features'
import bs58 from 'bs58'
import { signWithExternalSolanaWallet, type ConnectedExternalWallet } from './externalWallets'
import type { PreparedSolanaTransaction, WalletRecord } from './walletVault'
import { canonical, decodeBase64, encodeBase64, PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC } from './privatepay'

export type RstDistributionRule = Readonly<{
  version: '1.0'; protocol: 'RST'; operation: 'distribution'
  asset: Readonly<{ chain: 'solana'; standard: 'SPL'; mint: string }>
  payer: string; input: Readonly<{ amount: string }>
  recipients: readonly [
    Readonly<{ id: 'recipient_1'; address: string; allocation: Readonly<{ operator: 'scale'; value: 8000 }> }>,
    Readonly<{ id: 'recipient_2'; address: string; allocation: Readonly<{ operator: 'complement' }> }>,
  ]
  constraints: Readonly<{ conservation: true; reject_overflow: true; reject_invalid_recipients: true; minimum_total_allocation: 10000 }>
  settlement: Readonly<{ provider: 'PDAO_PrivatePay'; mode: 'public_atomic'; atomic: true }>
  authorisation: Readonly<{ required: true; signer: 'PDAO_WALLET' }>
}>

export type RstChallenge = Readonly<{
  version: 1; origin: string; payer: string; rule_hash: string; plan_hash: string; nonce: string; issued_at: string; expires_at: string
}>
export type RstPreview = Readonly<{
  status: 'review_required'; rule: RstDistributionRule
  plan: Readonly<{
    version: '1.0'; protocol: 'RST'; operation: 'distribution'; network: 'solana-mainnet-beta'
    asset: Readonly<{ standard: 'SPL'; mint: string }>; payer: string; input_amount_base_units: string
    recipients: readonly Readonly<{ id: string; address: string; allocation_units: string; amount_base_units: string }>[]
    settlement: Readonly<{ provider: 'PDAO_PrivatePay'; mode: 'public_atomic'; atomic: boolean }>
  }>
  challenge: RstChallenge; signing_message_base64: string
  settlement_capability: Readonly<{ state: 'execution_ready' | 'awaiting_private_batch_provider' }>
}>
export type RstAuthorization = Readonly<{
  authorization_id: string; receipt_id: string; rule_hash: string; plan_hash: string; message_hash: string; authorization_hash: string
  status: 'authorised'; execution_reference: null; settlement_status: string; authorised_at: string; expires_at: string
  payer: string; signature: string
}>
export type RstBatchRequest = Readonly<{
  authorization_id: string; version: '1'; request_id: string; idempotency_key: string; chain: 'solana'
  asset: Readonly<{ symbol: 'USDC'; mint: string; decimals: 6 }>; rule_hash: string; execution_plan_hash: string
  input_amount: string; recipients: readonly Readonly<{ recipient: string; amount: string }>[]; deadline: number
  authorisation: Readonly<{ signer: string; signature: string; message_hash: string }>
}>
export type RstBatch = Readonly<{
  status: 'signature_required' | 'pending' | 'settled' | 'failed' | 'reconciliation_required'; request_id: string; idempotency_key: string
  transaction_id?: string; receipt_id: string; message?: string; prepared?: PreparedSolanaTransaction
  receipt?: Readonly<{ status: 'settled'; transaction_id: string; settled_amount: string; recipients: readonly Readonly<{ recipient: string; amount: string; status: 'settled' }>[] }>
}>

const route = `${PRIVATEPAY_ORIGIN}/api/rst/distributions`
const addressPattern = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Agent Exchange returned an unreadable RST response.')
  return value as Record<string, unknown>
}

async function request(path: string, body: unknown, signal: AbortSignal, fetchImpl: typeof fetch) {
  signal.throwIfAborted()
  const response = await fetchImpl(`${route}/${path}`, {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
    headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const result = object(await response.json())
  signal.throwIfAborted()
  if (!response.ok) throw new Error(typeof result.message === 'string' ? result.message : 'RST distribution request was not accepted.')
  return result
}

async function sha256Hex(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export function usdcBaseUnits(value: string): string {
  const match = value.trim().match(/^(0|[1-9][0-9]{0,12})(?:\.([0-9]{1,6}))?$/)
  if (!match) throw new Error('Enter a USDC amount with up to six decimal places.')
  const units = BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0') || '0')
  if (units <= 0n) throw new Error('Enter a USDC amount greater than zero.')
  return units.toString()
}

export function createRstDistributionRule(payer: string, amount: string, recipient1: string, recipient2: string): RstDistributionRule {
  if (![payer, recipient1, recipient2].every(value => addressPattern.test(value)) || new Set([payer, recipient1, recipient2]).size !== 3) {
    throw new Error('Use three different canonical Solana addresses for the payer and recipients.')
  }
  const recipients = [
    Object.freeze({ id: 'recipient_1' as const, address: recipient1, allocation: Object.freeze({ operator: 'scale' as const, value: 8000 as const }) }),
    Object.freeze({ id: 'recipient_2' as const, address: recipient2, allocation: Object.freeze({ operator: 'complement' as const }) }),
  ] as const
  return Object.freeze({
    version: '1.0', protocol: 'RST', operation: 'distribution',
    asset: Object.freeze({ chain: 'solana', standard: 'SPL', mint: PRIVATEPAY_USDC }), payer,
    input: Object.freeze({ amount: usdcBaseUnits(amount) }),
    recipients: Object.freeze(recipients),
    constraints: Object.freeze({ conservation: true, reject_overflow: true, reject_invalid_recipients: true, minimum_total_allocation: 10000 }),
    settlement: Object.freeze({ provider: 'PDAO_PrivatePay', mode: 'public_atomic', atomic: true }),
    authorisation: Object.freeze({ required: true, signer: 'PDAO_WALLET' }),
  })
}

export async function previewRstDistribution(rule: RstDistributionRule, signal: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<RstPreview> {
  const value = await request('preview', { rule }, signal, fetchImpl)
  if (value.status !== 'review_required' || !value.challenge || typeof value.signing_message_base64 !== 'string') throw new Error('Agent Exchange returned an incomplete RST review.')
  const preview = value as unknown as RstPreview
  if (canonical(preview.rule) !== canonical(rule) || preview.challenge.payer !== rule.payer || preview.plan.payer !== rule.payer ||
      preview.plan.asset?.mint !== rule.asset.mint || preview.plan.input_amount_base_units !== rule.input.amount ||
      preview.plan.recipients.length !== 2 || preview.plan.recipients.some((recipient, index) => recipient.address !== rule.recipients[index]?.address) ||
      preview.plan.recipients[0]?.allocation_units !== '8000' || preview.plan.recipients[1]?.allocation_units !== '2000' ||
      preview.plan.recipients.reduce((total, recipient) => total + BigInt(recipient.amount_base_units), 0n).toString() !== rule.input.amount) {
    throw new Error('Agent Exchange changed the reviewed RST rule or calculated allocation.')
  }
  if (await sha256Hex(canonical(preview.rule)) !== preview.challenge.rule_hash ||
      await sha256Hex(canonical(preview.plan)) !== preview.challenge.plan_hash) {
    throw new Error('The RST rule or execution-plan hash does not match the reviewed content.')
  }
  const bytes = decodeBase64(preview.signing_message_base64)
  const text = new TextDecoder().decode(bytes)
  if (!text.startsWith('PDAO Wallet RST distribution authorization v1\n') || !text.includes(`payer=${rule.payer}\n`) ||
      !text.includes(`rule_hash=${preview.challenge.rule_hash}\n`) || !text.includes(`plan_hash=${preview.challenge.plan_hash}\n`)) {
    throw new Error('The RST signing message does not match the reviewed payer and plan.')
  }
  return preview
}

export async function authorizeRstDistribution(preview: RstPreview, signature: Uint8Array, signal: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<RstAuthorization> {
  const message = decodeBase64(preview.signing_message_base64)
  if (signature.length !== 64 || !await verifyAsync(signature, message, bs58.decode(preview.challenge.payer), { zip215: false })) {
    throw new Error('The wallet signature does not match this RST review.')
  }
  const value = await request('authorize', { rule: preview.rule, challenge: preview.challenge, signature: encodeBase64(signature) }, signal, fetchImpl)
  if (value.status !== 'authorised' || typeof value.authorization_id !== 'string' || typeof value.receipt_id !== 'string' ||
      value.rule_hash !== preview.challenge.rule_hash || value.plan_hash !== preview.challenge.plan_hash) {
    throw new Error('Agent Exchange returned an RST receipt for different terms.')
  }
  return value as unknown as RstAuthorization
}

export async function signExternalRstPreview(connected: Extract<ConnectedExternalWallet, { chain: 'solana' }>, preview: RstPreview): Promise<Uint8Array> {
  const payer = preview.challenge.payer
  const feature = (connected.wallet.features as Partial<SolanaSignMessageFeature>)[SolanaSignMessage]
  const account = connected.wallet.accounts.find(candidate => candidate.address === payer && candidate.chains.includes('solana:mainnet') && candidate.features.includes(SolanaSignMessage))
  if (connected.address !== payer || connected.solanaChain && connected.solanaChain !== 'solana:mainnet' || !account || !feature?.signMessage) {
    throw new Error('Connect the reviewed Solana payer with message signing enabled.')
  }
  const message = decodeBase64(preview.signing_message_base64)
  const results = await feature.signMessage({ account, message: message.slice() })
  const result = results?.[0]
  if (results.length !== 1 || !(result?.signedMessage instanceof Uint8Array) || result.signedMessage.length !== message.length ||
      !message.every((byte, index) => byte === result.signedMessage[index]) || !(result.signature instanceof Uint8Array) || result.signature.length !== 64 ||
      result.signatureType && result.signatureType !== 'ed25519') throw new Error('The wallet returned a different RST message or signature format.')
  if (!await verifyAsync(result.signature, message, bs58.decode(payer), { zip215: false })) throw new Error('The wallet signature does not match the reviewed payer.')
  return result.signature.slice()
}

export function createRstBatchRequest(preview: RstPreview, authorization: RstAuthorization, ids: { requestId: string; idempotencyKey: string }): RstBatchRequest {
  const deadline = Math.floor(Date.parse(authorization.expires_at) / 1000) - 1
  if (!Number.isSafeInteger(deadline) || deadline <= Math.floor(Date.now() / 1000)) throw new Error('The RST authorisation expired. Review and authorise the rule again.')
  return Object.freeze({
    authorization_id: authorization.authorization_id, version: '1', request_id: ids.requestId, idempotency_key: ids.idempotencyKey, chain: 'solana',
    asset: Object.freeze({ symbol: 'USDC', mint: preview.plan.asset.mint, decimals: 6 as const }),
    rule_hash: authorization.rule_hash, execution_plan_hash: authorization.plan_hash,
    input_amount: preview.plan.input_amount_base_units,
    recipients: Object.freeze(preview.plan.recipients.map(recipient => Object.freeze({ recipient: recipient.address, amount: recipient.amount_base_units }))),
    deadline,
    authorisation: Object.freeze({ signer: preview.plan.payer, signature: authorization.signature, message_hash: authorization.message_hash }),
  })
}

export async function executeRstBatch(requestValue: RstBatchRequest, signedTransaction: string | undefined, signal: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<RstBatch> {
  const value = await request('execute-batch', { ...requestValue, ...(signedTransaction ? { signed_transaction_base64: signedTransaction } : {}) }, signal, fetchImpl)
  if (!['signature_required', 'pending', 'settled', 'failed', 'reconciliation_required'].includes(String(value.status)) || value.request_id !== requestValue.request_id || value.idempotency_key !== requestValue.idempotency_key) {
    throw new Error('Agent Exchange returned a batch for different RST terms.')
  }
  return value as unknown as RstBatch
}

export async function signRstBatch(local: WalletRecord | undefined, external: Extract<ConnectedExternalWallet, { chain: 'solana' }> | undefined,
  passphrase: string | undefined, batch: RstBatch): Promise<string> {
  if (!batch.prepared) throw new Error('The provider did not return a signable atomic batch.')
  if (local) return (await import('./walletVault')).signPreparedSolanaTransaction(local, passphrase, batch.prepared, local.solanaAddress || '')
  if (external) return signWithExternalSolanaWallet(external, batch.prepared)
  throw new Error('Connect the authorised Solana payer to sign the atomic batch.')
}

