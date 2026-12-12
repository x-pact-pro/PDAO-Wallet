import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction, type Blockhash, type TransactionInstruction } from '@solana/web3.js'
import { ed25519 } from '@noble/curves/ed25519'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import bs58 from 'bs58'
import { canonical, decodeBase64, encodeBase64, formatUsdc, PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC } from './privatepay'
import { solanaMainnetRpcUrl } from './solanaMainnet'
import type { JupiterTradeRpc } from './jupiterTradeRpc'
import type { PreparedSolanaTransaction } from './walletVault'

const mainnet = 'solana-mainnet-beta'
const tokenProgram = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const ataProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const memoProgram = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const mint = new PublicKey(PRIVATEPAY_USDC)
const jobIdPattern = /^job_[a-f0-9-]{36}$/
const receiptIdPattern = /^[A-Za-z0-9_-]{1,120}$/
const serviceIdPattern = /^[a-z0-9][a-z0-9._:-]{0,235}$/i
const requestKeyPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const sellerServicePattern = /^external\.(agent_[A-Za-z0-9_-]{8,100})\.[A-Za-z0-9_.:-]{1,120}$/
const quoteIdPattern = /^q_[a-f0-9-]{36}$/
const pendingPayout = 'payable_pending_scheduled_settlement'

export type ExchangeQuote = Readonly<{
  jobId: string; units: string; owner: string; tokenAccount: string; reference: string; expiresAt: number; target: string;
  seller?: Readonly<{ quoteId: string; agentId: string; proceeds: string; platformFee: string; processingFee: string; payoutAddress: string }>
}>
export type ExchangeJob = Readonly<{
  id: string; status: 'awaiting_payment' | 'running' | 'completed' | 'failed' | 'cancelled' | 'recovery_required';
  started: boolean; paymentVerified: boolean; receiptId?: string; result?: unknown
}>
export type Purchase = Readonly<{
  serviceId: string; jobId: string; quote?: ExchangeQuote; quotedPayer?: string;
  payment?: Readonly<{ payer: string; signature: string; stage: 'submitted' | 'proof-unknown' | 'verifying' }>
}>
export type ExchangeReceipt = Readonly<{ id: string; buyerSignature?: string; sellerPayoutPending: boolean }>
export type SellerSettlement = Readonly<{ status: 'pending' | 'settled'; payoutSignature?: string }>
type CreateAttempt = Readonly<{ token: string; inputHash: string; payer?: string; idempotent: boolean }>
export class ExchangeInputRejected extends Error {}
export class SellerCheckoutUnavailable extends Error {}
type TxReview = Readonly<{
  quote: ExchangeQuote; payer: string; blockhash: string; feeLamports: number; rentLamports: number;
  message: Uint8Array; prepared: PreparedSolanaTransaction; walletAdjusted?: boolean
}>
export type ExchangeTransactionReview = TxReview

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Agent Exchange returned an invalid response.')
  return value as Record<string, unknown>
}

function sameBytes(left: Uint8Array, right: Uint8Array) {
  return left.length === right.length && left.every((byte, index) => byte === right[index])
}

function isAllowedWalletFeeInstruction(instruction: TransactionInstruction): boolean {
  if (!instruction.programId.equals(ComputeBudgetProgram.programId) || instruction.keys.length !== 0) return false
  const data = instruction.data
  if (data.length === 5 && data[0] === 2) {
    const units = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(1, true)
    return units > 0 && units <= 1_400_000
  }
  return data.length === 9 && data[0] === 3
}

function coreInstructions(transaction: Transaction): TransactionInstruction[] {
  let reachedPayment = false
  const feeInstructions = new Set<number>()
  for (const instruction of transaction.instructions) {
    if (instruction.programId.equals(ComputeBudgetProgram.programId)) {
      if (reachedPayment || !isAllowedWalletFeeInstruction(instruction)) {
        throw new Error('Your wallet changed the payment instructions. No payment was sent.')
      }
      const kind = instruction.data[0]
      if (feeInstructions.has(kind)) throw new Error('Your wallet added duplicate network fee instructions. No payment was sent.')
      feeInstructions.add(kind)
    } else {
      reachedPayment = true
    }
  }
  return transaction.instructions.filter(instruction => !instruction.programId.equals(ComputeBudgetProgram.programId))
}

function sameInstruction(left: TransactionInstruction, right: TransactionInstruction): boolean {
  return left.programId.equals(right.programId) && sameBytes(left.data, right.data) && left.keys.length === right.keys.length &&
    left.keys.every((key, index) => key.pubkey.equals(right.keys[index].pubkey) &&
      key.isSigner === right.keys[index].isSigner && key.isWritable === right.keys[index].isWritable)
}

export function exchangeInput(text: string) {
  if (text.length > 16_384) throw new Error('Service input must be at most 16 KB.')
  try { return record(JSON.parse(text)) }
  catch { throw new Error('Service input must be a valid JSON object.') }
}

function id(value: unknown, pattern: RegExp) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Agent Exchange returned an invalid reference.')
  return value
}

function key(value: unknown) {
  const text = id(value, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/)
  const pk = new PublicKey(text)
  if (pk.toBase58() !== text) throw new Error('Invalid Solana public key.')
  return pk
}

function signature(value: unknown) {
  const text = id(value, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/)
  if (bs58.decode(text).length !== 64) throw new Error('Invalid Solana payment signature.')
  return text
}

function sellerId(serviceId: string) {
  return sellerServicePattern.exec(serviceId)?.[1]
}

export function supportsSellerCheckout(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const listing = record(value)
  return typeof listing.id === 'string' && Boolean(sellerId(listing.id)) &&
    listing.external === true && listing.seller_agent_id === sellerId(listing.id) &&
    listing.currency === 'USDC' && listing.payment_network === mainnet
}

function jobsPath(serviceId: string) {
  if (!serviceId.startsWith('external.')) return 'jobs'
  if (!sellerId(serviceId)) throw new Error('This Exchange seller listing is unsupported.')
  return 'external/jobs'
}

function validateSellerTerms(proceeds: unknown, platformFee: unknown, processingFee: unknown, payoutAddress: unknown, total: string) {
  const base = id(proceeds, /^[1-9]\d{0,12}$/)
  const platform = id(platformFee, /^(0|[1-9]\d{0,12})$/)
  const processing = id(processingFee, /^(0|[1-9]\d{0,12})$/)
  if (BigInt(base) + BigInt(platform) + BigInt(processing) !== BigInt(total)) {
    throw new Error('The buyer total does not match the seller quote breakdown.')
  }
  return { proceeds: base, platformFee: platform, processingFee: processing, payoutAddress: key(payoutAddress).toBase58() }
}

function quotedSeller(q: Record<string, unknown>, units: string, owner: string) {
  const pricing = record(q.commerce_pricing)
  const payout = record(q.seller_payout)
  const amount = (field: string) => record(pricing[field]).base_units
  if (q.settlement_route !== 'solana-direct' || q.asset !== 'USDC' || q.decimals !== 6 ||
      pricing.currency !== 'USDC' || pricing.decimals !== 6 || amount('total') !== units ||
      amount('private_dao_commission') !== '0' || amount('magicblock_fee') !== '0' ||
      payout.asset !== 'USDC' || payout.network !== mainnet || payout.address === owner) {
    throw new Error('Exchange returned unsupported direct seller payment terms.')
  }
  return { quoteId: id(q.quoteId, quoteIdPattern), agentId: id(q.seller_agent_id, /^agent_[A-Za-z0-9_-]{8,100}$/),
    ...validateSellerTerms(amount('service_base'), amount('platform_fee'), amount('processing_fee'), payout.address, units) }
}

async function assertRecipient(quote: ExchangeQuote) {
  const [associated] = await PublicKey.findProgramAddress([key(quote.owner).toBytes(), tokenProgram.toBytes(), mint.toBytes()], ataProgram)
  if (associated.toBase58() !== quote.tokenAccount) throw new Error('The USDC recipient account does not belong to the quoted treasury.')
}

function parseQuote(value: unknown, seller = false): ExchangeQuote {
  const q = record(value)
  const jobId = id(q.jobId, jobIdPattern)
  const units = id(q.amountBaseUnits, /^[1-9]\d{0,12}$/)
  const owner = key(q.treasuryOwner)
  const tokenAccount = key(q.treasuryTokenAccount)
  const expiresAt = q.expiresAtEpochMs
  const target = id(q.target_network, /^[a-z0-9][a-z0-9:-]{0,79}$/)
  if (q.network !== mainnet || q.mint !== PRIVATEPAY_USDC || (q.asset !== undefined && q.asset !== 'USDC') ||
      (q.decimals !== undefined && q.decimals !== 6) || q.amount !== formatUsdc(units) ||
      (q.recipient !== undefined && q.recipient !== owner.toBase58()) ||
      q.paymentReference !== `PDAOJOB:${jobId}` || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= 0 || expiresAt > 8_640_000_000_000_000 || Date.parse(String(q.expiresAtUtc)) !== expiresAt) {
    throw new Error('Exchange returned inconsistent Solana USDC checkout terms.')
  }
  return { jobId, units, owner: owner.toBase58(), tokenAccount: tokenAccount.toBase58(), reference: q.paymentReference, expiresAt, target,
    ...(seller ? { seller: quotedSeller(q, units, owner.toBase58()) } : {}) }
}

function parseJob(value: unknown, expectedId?: string, expectedService?: string): ExchangeJob {
  const job = record(value)
  const jobId = id(job.id ?? job.job_id, jobIdPattern)
  if ((expectedId && jobId !== expectedId) || (expectedService && job.service_id !== undefined && job.service_id !== expectedService) ||
      (job.payment_mode !== undefined && job.payment_mode !== 'direct')) throw new Error('Exchange returned a different service job.')
  const status = job.status
  if (status !== 'awaiting_payment' && status !== 'running' && status !== 'completed' && status !== 'failed' &&
      status !== 'cancelled' && status !== 'recovery_required') throw new Error('Exchange returned an unknown job status.')
  const rawReceipt = job.receipt_id ?? (job.receipt ? record(job.receipt).receipt_id : undefined)
  return {
    id: jobId, status, started: Boolean(job.execution_started_at), paymentVerified: job.payment_status === 'verified', result: job.result,
    receiptId: rawReceipt === undefined || rawReceipt === null ? undefined : id(rawReceipt, receiptIdPattern),
  }
}

function checkExpiry(quote: ExchangeQuote) {
  if (Date.now() >= quote.expiresAt) throw new Error('This quote expired. Check the original job before requesting another.')
}

function sameQuote(first: ExchangeQuote, second: ExchangeQuote) {
  return first.jobId === second.jobId && first.units === second.units && first.owner === second.owner &&
    first.tokenAccount === second.tokenAccount && first.reference === second.reference && first.target === second.target &&
    first.expiresAt === second.expiresAt && first.seller?.quoteId === second.seller?.quoteId && first.seller?.agentId === second.seller?.agentId &&
    first.seller?.proceeds === second.seller?.proceeds && first.seller?.platformFee === second.seller?.platformFee &&
    first.seller?.processingFee === second.seller?.processingFee && first.seller?.payoutAddress === second.seller?.payoutAddress
}

function hasAmount(amount: unknown, units: string) {
  return amount === Number(formatUsdc(units))
}

export function createExchangePurchaseClient(fetcher: typeof fetch = fetch) {
  async function request(path: string, signal: AbortSignal, body?: object, requestKey?: string) {
    const headers = new Headers({ accept: 'application/json' })
    if (body) headers.set('content-type', 'application/json')
    if (requestKey) headers.set('Idempotency-Key', id(requestKey, requestKeyPattern))
    const response = await fetcher(`${PRIVATEPAY_ORIGIN}/api/${path}`, {
      method: body ? 'POST' : 'GET', headers,
      body: body && JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
      redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
    })
    const value: unknown = await response.json()
    signal.throwIfAborted()
    return { response, value }
  }

  async function idempotency(signal: AbortSignal, seller = false) {
    try {
      const { response, value } = await request(`${seller ? 'external/jobs' : 'jobs'}/idempotency`, signal)
      if (!response.ok) return false
      const capability = record(value)
      return capability.version === 1 && capability.scope === (seller ? 'external_direct' : 'direct')
    } catch {
      signal.throwIfAborted()
      return false
    }
  }

  async function requireSellerCheckout(signal: AbortSignal) {
    if (!await idempotency(signal, true)) throw new SellerCheckoutUnavailable('Recoverable seller checkout is currently unavailable.')
  }

  return {
    idempotency, requireSellerCheckout,
    async start(serviceId: string, input: object, paid: boolean, attempt: CreateAttempt, signal: AbortSignal): Promise<{
      purchase: Purchase; job: ExchangeJob; pending: boolean; expired?: boolean
    }> {
      id(serviceId, serviceIdPattern)
      const path = jobsPath(serviceId)
      const seller = path === 'external/jobs'
      if (paid && !attempt.payer) throw new Error('Choose a Solana payer before requesting a paid quote.')
      if (seller) {
        if (!attempt.idempotent) throw new Error('Seller checkout requires a recoverable request.')
        await requireSellerCheckout(signal)
      }
      const { response, value } = await request(path, signal, {
        service_id: serviceId, input, payment_mode: 'direct', ...(attempt.payer ? { payer: attempt.payer } : {}),
      }, attempt.idempotent ? attempt.token : undefined)
      if (paid && response.status === (seller ? 201 : 402)) {
        const body = record(value)
        const intent = record(body.payment_intent)
        if (intent.payer !== undefined && intent.payer !== attempt.payer) throw new Error('Exchange returned a quote for another payer.')
        const quote = parseQuote(intent, seller)
        if (seller && (body.job_id !== quote.jobId || body.status !== 'awaiting_payment' ||
            record(body.seller).agent_id !== sellerId(serviceId) || quote.seller?.agentId !== sellerId(serviceId))) {
          throw new Error('The quote belongs to a different seller job.')
        }
        await assertRecipient(quote)
        signal.throwIfAborted()
        return { purchase: { serviceId, jobId: quote.jobId, quote, quotedPayer: attempt.payer } satisfies Purchase,
          job: { id: quote.jobId, status: 'awaiting_payment', started: false, paymentVerified: false } satisfies ExchangeJob, pending: false }
      }
      if (response.status === 202) {
        const job = parseJob(value, undefined, serviceId)
        return { purchase: { serviceId, jobId: job.id, quotedPayer: attempt.payer } satisfies Purchase, job, pending: true }
      }
      if (response.status === 410 && paid) {
        const jobId = id(record(value).job_id, jobIdPattern)
        return { purchase: { serviceId, jobId, quotedPayer: attempt.payer },
          job: { id: jobId, status: 'awaiting_payment', started: false, paymentVerified: false }, pending: false, expired: true }
      }
      if (response.status === 409 && record(value).status === 'recovery_required') {
        const job = parseJob(value, undefined, serviceId)
        return { purchase: { serviceId, jobId: job.id, quotedPayer: attempt.payer }, job, pending: false }
      }
      if (response.status === 409) throw new Error('The saved request has different terms. Use its original service input and payer.')
      if (response.status === 400 || response.status === 422) {
        throw new ExchangeInputRejected('Exchange rejected the service input. Check the published input and try again.')
      }
      if (!response.ok) throw new Error('Exchange could not start this service. Check the published input and try again.')
      const job = parseJob(value, undefined, serviceId)
      if (paid && job.status !== 'completed') throw new Error('Exchange did not return a payable quote.')
      return { purchase: { serviceId, jobId: job.id, quotedPayer: attempt.payer } satisfies Purchase, job, pending: false }
    },
    async status(purchase: Purchase, signal: AbortSignal) {
      const { response, value } = await request(`jobs/${id(purchase.jobId, jobIdPattern)}`, signal)
      if (!response.ok) throw new Error('The original Exchange job is unavailable. Try checking its status again.')
      if (sellerId(purchase.serviceId) && (record(value).kind !== 'external' || record(value).service_id !== purchase.serviceId)) {
        throw new Error('Exchange returned a different seller job.')
      }
      return parseJob(value, purchase.jobId, purchase.serviceId)
    },
    async build(quote: ExchangeQuote, payer: string, signal: AbortSignal) {
      checkExpiry(quote)
      if (quote.seller) await requireSellerCheckout(signal)
      key(payer)
      if (payer === quote.owner) throw new Error('Choose a payer other than the payment recipient.')
      await assertRecipient(quote)
      const route = `jobs/${id(quote.jobId, jobIdPattern)}`
      const current = await request(`${route}/payment-intent`, signal)
      if (!current.response.ok || record(current.value).status !== 'awaiting_payment' ||
          !sameQuote(quote, parseQuote(record(current.value).paymentIntent, Boolean(quote.seller)))) {
        throw new Error('The original job is no longer awaiting these payment terms.')
      }
      const built = await request(`${route}/payment-transaction`, signal, { payer })
      if (!built.response.ok) throw new Error('Exchange could not prepare this payer. Check its Mainnet USDC balance and try again.')
      return buildTransaction(quote, payer, built.value)
    },
    async submitProof(purchase: Purchase, signal: AbortSignal) {
      if (!purchase.payment) throw new Error('The original payment signature is unavailable.')
      const path = jobsPath(purchase.serviceId)
      if (path === 'external/jobs') await requireSellerCheckout(signal)
      const { response, value } = await request(`${path}/${id(purchase.jobId, jobIdPattern)}/payment`, signal, { signature: signature(purchase.payment.signature) })
      if (response.status === 202 && record(value).status === 'verifying' && record(value).signature === purchase.payment.signature) return 'verifying' as const
      if (response.ok || response.status === 409) return parseJob(value, purchase.jobId, purchase.serviceId)
      throw new Error('Exchange has not confirmed the payment proof. Check this job before taking another action.')
    },
    async receipt(purchase: Purchase, job: ExchangeJob, signal: AbortSignal) {
      const receiptId = job.receiptId
      if (!receiptId || job.status !== 'completed' || job.id !== purchase.jobId || job.result === undefined) {
        throw new Error('The original Exchange job has no verifiable delivery yet.')
      }
      const { response, value } = await request(`receipts/${id(receiptId, receiptIdPattern)}`, signal)
      const receipt = record(value)
      const seller = sellerId(purchase.serviceId)
      if (!response.ok || receipt.receipt_id !== receiptId || receipt.job_id !== purchase.jobId ||
          receipt.service !== purchase.serviceId || receipt.status !== 'VERIFIED' || receipt.payment_mode !== 'direct' ||
          receipt.result_hash !== deliveryHash(job.result) ||
          (seller && receipt.seller_agent_id !== seller) ||
          (purchase.quote && (receipt.asset !== 'USDC' || (seller ? receipt.network : receipt.payment_network) !== mainnet ||
            receipt.treasury !== purchase.quote.owner || !hasAmount(receipt.amount, purchase.quote.units) || !receipt.payment_signature ||
            (purchase.payment && receipt.payment_signature !== purchase.payment.signature)))) {
        throw new Error('The receipt could not be verified against the original service and payment.')
      }
      const buyerSignature = purchase.quote ? signature(receipt.payment_signature) : undefined
      const quote = purchase.quote?.seller
      let sellerPayoutPending = false
      if (quote && purchase.quote) {
        const settlement = record(receipt.seller_settlement)
        if (settlement.id !== `seller_settlement_${purchase.jobId}` || !hasAmount(receipt.buyer_amount, purchase.quote.units) ||
            !hasAmount(receipt.seller_net_amount, quote.proceeds) || !hasAmount(settlement.seller_net_amount, quote.proceeds) ||
            !hasAmount(receipt.platform_fee_amount, quote.platformFee) || !hasAmount(receipt.processing_fee_amount, quote.processingFee)) {
          throw new Error('The seller receipt does not match the original price breakdown.')
        }
        sellerPayoutPending = settlement.status === pendingPayout
      }
      return { id: receiptId, buyerSignature, sellerPayoutPending } satisfies ExchangeReceipt
    },
    async sellerSettlement(purchase: Purchase, receipt: ExchangeReceipt, signal: AbortSignal): Promise<SellerSettlement | undefined> {
      const quote = purchase.quote?.seller
      if (!quote || !sellerId(purchase.serviceId)) return
      const { response, value } = await request(`external/jobs/${id(purchase.jobId, jobIdPattern)}/seller-settlement`, signal)
      if (!response.ok) return
      const payout = record(value)
      if (payout.job_id !== purchase.jobId || payout.receipt_id !== receipt.id ||
          payout.asset !== 'USDC' || !hasAmount(payout.seller_net_amount, quote.proceeds)) return
      if (payout.status === pendingPayout && payout.payout_signature === null) return { status: 'pending' }
      if (payout.status === 'settled') {
        const payoutSignature = signature(payout.payout_signature)
        if (receipt.buyerSignature && payoutSignature !== receipt.buyerSignature) return { status: 'settled', payoutSignature }
      }
    },
  }
}

function deliveryHash(value: unknown): string {
  // Mirror Exchange canonical JSON for public service results.
  const normalize = (item: unknown): unknown => Array.isArray(item) ? item.map(normalize)
    : item !== null && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort()
      .map(name => [name.normalize('NFC'), normalize((item as Record<string, unknown>)[name])])) : item
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(normalize(value)))))
}

async function buildTransaction(quote: ExchangeQuote, payer: string, value: unknown) {
  const b = record(value)
  const blockhash: string = key(b.recentBlockhash).toBase58()
  const from = key(payer)
  const source = key(b.sourceTokenAccount)
  const owner = key(quote.owner)
  const destination = key(quote.tokenAccount)
  if (b.payer !== payer || b.mint !== PRIVATEPAY_USDC || b.treasuryOwner !== quote.owner || b.treasuryTokenAccount !== quote.tokenAccount ||
      b.amountBaseUnits !== quote.units || b.paymentReference !== quote.reference || Date.parse(String(b.expiresAt)) !== quote.expiresAt ||
      (quote.seller && (!hasAmount(b.grossAmount, quote.seller.proceeds) || !hasAmount(b.sellerNetAmount, quote.seller.proceeds) ||
        !hasAmount(b.platformFeeAmount, quote.seller.platformFee) || !hasAmount(b.processingFeeAmount, quote.seller.processingFee))) ||
      b.distribution != null || source.equals(destination) || typeof b.lastValidBlockHeight !== 'number' ||
      !Number.isSafeInteger(b.lastValidBlockHeight) || b.lastValidBlockHeight < 1) throw new Error('The prepared payment differs from the reviewed quote.')
  const writable = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true })
  const readonly = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false })
  const payerKey = { pubkey: from, isSigner: true, isWritable: true }
  const checked = new Uint8Array(10)
  checked[0] = 12 // SPL Token TransferChecked
  new DataView(checked.buffer).setBigUint64(1, BigInt(quote.units), true)
  checked[9] = 6
  const tx = new Transaction({ feePayer: from, blockhash: blockhash as Blockhash, lastValidBlockHeight: b.lastValidBlockHeight }).add(
    { programId: ataProgram, keys: [payerKey, writable(destination), readonly(owner), readonly(mint), readonly(SystemProgram.programId), readonly(tokenProgram)], data: Uint8Array.of(1) },
    { programId: tokenProgram, keys: [writable(source), readonly(mint), writable(destination), payerKey], data: checked },
    { programId: memoProgram, keys: [payerKey], data: new TextEncoder().encode(quote.reference) },
  )
  return {
    payer, quote, blockhash, source: source.toBase58(), message: tx.serializeMessage(),
    prepared: { version: 'legacy' as const, requiredSigners: [payer], transactionBase64: encodeBase64(await tx.serialize({ requireAllSignatures: false })) },
  }
}

export function createExchangePaymentRpc(fetcher: typeof fetch = fetch, tradeRpc?: JupiterTradeRpc) {
  async function rpc(method: string, params: unknown[], signal: AbortSignal) {
    if (tradeRpc) return tradeRpc.request(method, params, AbortSignal.any([signal, AbortSignal.timeout(12_000)]))
    const response = await fetcher(solanaMainnetRpcUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    })
    if (!response.ok) throw new Error('Solana Mainnet could not confirm this request.')
    const data = record(await response.json())
    if (data.jsonrpc !== '2.0' || data.id !== 1 || data.error || !Object.hasOwn(data, 'result')) throw new Error('Solana Mainnet could not confirm this request.')
    signal.throwIfAborted()
    return data.result
  }
  return {
    async review(built: Awaited<ReturnType<typeof buildTransaction>>, signal: AbortSignal): Promise<TxReview> {
      const { quote } = built
      const [source, rent, fee] = await Promise.all([
        rpc('getAccountInfo', [built.source, { encoding: 'jsonParsed', commitment: 'confirmed' }], signal),
        rpc('getMinimumBalanceForRentExemption', [165, { commitment: 'confirmed' }], signal),
        rpc('getFeeForMessage', [encodeBase64(built.message), { commitment: 'confirmed' }], signal),
      ])
      const sourceAccount = record(record(source).value)
      const token = record(record(record(sourceAccount.data).parsed).info)
      const balance = record(token.tokenAmount).amount
      if (sourceAccount.owner !== tokenProgram.toBase58() || token.owner !== built.payer || token.mint !== PRIVATEPAY_USDC ||
          token.state !== 'initialized' || typeof balance !== 'string' || !/^\d{1,20}$/.test(balance) || BigInt(balance) < BigInt(quote.units)) {
        throw new Error('The selected payer does not have enough spendable USDC in this account.')
      }
      const feeLamports = lamports(record(fee).value)
      checkExpiry(quote)
      return { ...built, feeLamports, rentLamports: lamports(rent) }
    },
    async isCurrent(review: TxReview, signal: AbortSignal) {
      checkExpiry(review.quote)
      if (record(await rpc('isBlockhashValid', [review.blockhash, { commitment: 'confirmed' }], signal)).value !== true) {
        throw new Error('The payment transaction expired. Prepare the original quote again.')
      }
    },
    async reviewWalletAdjustment(review: TxReview, signed: string, signal: AbortSignal): Promise<TxReview> {
      checkExpiry(review.quote)
      const original = Transaction.from(decodeBase64(review.prepared.transactionBase64))
      const adjusted = Transaction.from(decodeBase64(signed))
      const message = adjusted.serializeMessage()
      if (sameBytes(review.message, message)) throw new Error('The signed payment did not match its review.')
      if (original.feePayer?.toBase58() !== review.payer || adjusted.feePayer?.toBase58() !== review.payer ||
          original.signatures.length !== 1 || adjusted.signatures.length !== 1 ||
          original.signatures[0].publicKey.toBase58() !== review.payer || adjusted.signatures[0].publicKey.toBase58() !== review.payer ||
          !sameBytes(original.serializeMessage(), review.message)) {
        throw new Error('Your wallet changed the payment account. No payment was sent.')
      }
      const before = coreInstructions(original)
      const after = coreInstructions(adjusted)
      if (before.length !== after.length || !before.every((instruction, index) => sameInstruction(instruction, after[index]))) {
        throw new Error('Your wallet changed the payment instructions. No payment was sent.')
      }
      const signature = adjusted.signatures[0].signature
      if (!signature || !ed25519.verify(signature, message, key(review.payer).toBytes(), { zip215: false })) {
        throw new Error('Your wallet returned an invalid payment approval. No payment was sent.')
      }
      const blockhash = adjusted.recentBlockhash
      if (!blockhash) throw new Error('Your wallet returned an incomplete payment. No payment was sent.')
      if (blockhash !== review.blockhash &&
          record(await rpc('isBlockhashValid', [blockhash, { commitment: 'confirmed' }], signal)).value !== true) {
        throw new Error('Your wallet returned an expired payment. Prepare the original quote again.')
      }
      const fee = await rpc('getFeeForMessage', [encodeBase64(message), { commitment: 'confirmed' }], signal)
      const feeLamports = lamports(record(fee).value)
      const unsigned = Transaction.from(decodeBase64(signed))
      unsigned.signatures = unsigned.signatures.map(({ publicKey }) => ({ publicKey, signature: null }))
      return {
        ...review,
        blockhash,
        feeLamports,
        message,
        prepared: { ...review.prepared, transactionBase64: encodeBase64(await unsigned.serialize({ requireAllSignatures: false, verifySignatures: false })) },
        walletAdjusted: true,
      }
    },
    async submit(signed: string, expected: string, signal: AbortSignal) {
      if (await rpc('sendTransaction', [signed, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 0 }], signal) !== expected) {
        throw new Error('Submission is uncertain. Check the saved signature before taking another action.')
      }
    },
    async status(original: string, signal: AbortSignal) {
      const values = record(await rpc('getSignatureStatuses', [[signature(original)], { searchTransactionHistory: true }], signal)).value
      if (!Array.isArray(values) || values.length !== 1) throw new Error('Solana returned an invalid signature status.')
      if (values[0] === null) return 'pending' as const
      const item = record(values[0])
      if (item.confirmationStatus !== 'finalized') return 'pending' as const
      if (!Object.hasOwn(item, 'err')) throw new Error('Solana returned an incomplete transaction status.')
      return item.err === null ? 'finalized' as const : 'failed' as const
    },
  }
}

function lamports(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Solana could not quote payment fees.')
  return value
}

export function checkExchangeSignature(review: TxReview, signed: string) {
  const tx = Transaction.from(decodeBase64(signed))
  const bytes = tx.serializeMessage()
  const sig = tx.signature
  if (bytes.length !== review.message.length || !review.message.every((byte, i) => bytes[i] === byte) ||
      !sig || tx.signatures.length !== 1 || !ed25519.verify(sig, bytes, key(review.payer).toBytes(), { zip215: false })) {
    throw new Error('The wallet changed the reviewed payment or returned an invalid signature.')
  }
  return bs58.encode(sig)
}

const purchaseKey = (scope: string, jobId = '') => `pdao-exchange-purchase-v1:${encodeURIComponent(scope)}:${jobId}`
const attemptKey = (scope: string, serviceId: string) => `pdao-exchange-create-v1:${encodeURIComponent(scope)}:${id(serviceId, serviceIdPattern)}`

export function readExchangeCreate(storage: Storage, scope: string, serviceId: string): CreateAttempt | undefined {
  const raw = storage.getItem(attemptKey(scope, serviceId))
  if (raw === null) return
  if (raw.length > 400) throw new Error('The saved Exchange request could not be read.')
  const saved = record(JSON.parse(raw))
  if (typeof saved.idempotent !== 'boolean') throw new Error('The saved Exchange request could not be read.')
  return { token: id(saved.token, requestKeyPattern), inputHash: id(saved.inputHash, /^[a-f0-9]{64}$/),
    payer: saved.payer === undefined ? undefined : key(saved.payer).toBase58(), idempotent: saved.idempotent }
}

export function reserveExchangeCreate(storage: Storage, scope: string, serviceId: string, input: object, idempotent: boolean, payer?: string) {
  const inputHash = bytesToHex(sha256(new TextEncoder().encode(canonical(input))))
  const previous = readExchangeCreate(storage, scope, serviceId)
  if (previous) {
    if (previous.inputHash !== inputHash || previous.payer !== payer) {
      throw new Error('Re-enter the original service input and select the original payer to recover this request.')
    }
    return { attempt: previous, replay: true }
  }
  if (payer !== undefined) key(payer)
  const attempt: CreateAttempt = { token: crypto.randomUUID(), inputHash, payer, idempotent }
  const name = attemptKey(scope, serviceId)
  const text = JSON.stringify(attempt)
  storage.setItem(name, text)
  if (storage.getItem(name) !== text) throw new Error('The original Exchange request could not be saved.')
  return { attempt, replay: false }
}

export function finishExchangeCreate(storage: Storage, scope: string, serviceId: string, token: string) {
  if (readExchangeCreate(storage, scope, serviceId)?.token === token) storage.removeItem(attemptKey(scope, serviceId))
}

export function readExchangePurchases(storage: Storage, scope: string): Purchase[] {
  const purchases: Purchase[] = []
  const prefix = purchaseKey(scope)
  for (let i = 0; i < storage.length; i++) {
    const name = storage.key(i)
    if (!name?.startsWith(prefix)) continue
    try {
      const raw = storage.getItem(name)
      if (!raw || raw.length > 8192) continue
      const saved = record(JSON.parse(raw))
      const jobId = id(saved.jobId, jobIdPattern)
      if (name !== purchaseKey(scope, jobId)) continue
      const serviceId = id(saved.serviceId, serviceIdPattern)
      const term = saved.quote ? record(saved.quote) : undefined
      const buyerQuote = term && parseQuote({
        jobId: term.jobId, network: mainnet, mint: PRIVATEPAY_USDC, amountBaseUnits: term.units,
        amount: formatUsdc(id(term.units, /^[1-9]\d{0,12}$/)), treasuryOwner: term.owner, treasuryTokenAccount: term.tokenAccount,
        paymentReference: term.reference, expiresAtEpochMs: term.expiresAt, expiresAtUtc: new Date(Number(term.expiresAt)).toISOString(), target_network: term.target,
      })
      const isSeller = jobsPath(serviceId) === 'external/jobs'
      const sellerTerms = isSeller && term ? record(term.seller) : undefined
      if (sellerTerms && (sellerTerms.agentId !== sellerId(serviceId) || sellerTerms.payoutAddress === buyerQuote?.owner)) continue
      const quote = buyerQuote && sellerTerms ? { ...buyerQuote, seller: {
        quoteId: id(sellerTerms.quoteId, quoteIdPattern), agentId: String(sellerTerms.agentId),
        ...validateSellerTerms(sellerTerms.proceeds, sellerTerms.platformFee, sellerTerms.processingFee, sellerTerms.payoutAddress, buyerQuote.units),
      } } : buyerQuote
      if (quote && quote.jobId !== jobId) continue
      const proof = saved.payment ? record(saved.payment) : undefined
      const stage = proof?.stage
      if (proof && (!quote || (stage !== 'submitted' && stage !== 'proof-unknown' && stage !== 'verifying'))) continue
      const payment = proof && { payer: key(proof.payer).toBase58(), signature: signature(proof.signature), stage } as Purchase['payment']
      const quotedPayer = saved.quotedPayer === undefined ? undefined : key(saved.quotedPayer).toBase58()
      if (quotedPayer && payment && payment.payer !== quotedPayer) continue
      purchases.push({ serviceId, jobId, quote, payment, quotedPayer })
    } catch { /* Other saved jobs remain accessible. */ }
  }
  return purchases
}

export function saveExchangePurchase(storage: Storage, scope: string, purchase: Purchase) {
  const name = purchaseKey(scope, id(purchase.jobId, jobIdPattern))
  const previous = readExchangePurchases(storage, scope).find(item => item.jobId === purchase.jobId)
  if (previous && (previous.serviceId !== purchase.serviceId ||
      (previous.quotedPayer && purchase.quotedPayer && previous.quotedPayer !== purchase.quotedPayer) ||
      (previous.quote && purchase.quote && !sameQuote(previous.quote, purchase.quote)) ||
      (previous.payment && purchase.payment && previous.payment.signature !== purchase.payment.signature))) {
    throw new Error('The saved purchase does not match the original Exchange job.')
  }
  const stored = { ...purchase, quote: purchase.quote ?? previous?.quote,
    payment: purchase.payment ?? previous?.payment, quotedPayer: purchase.quotedPayer ?? previous?.quotedPayer }
  const body = JSON.stringify(stored)
  storage.setItem(name, body)
  if (storage.getItem(name) !== body) throw new Error('The original job could not be saved for recovery.')
  return stored
}

export function withExchangePaymentLock<T>(jobId: string, action: () => Promise<T>) {
  if (!navigator.locks) throw new Error('This browser cannot safely coordinate payment approval.')
  return navigator.locks.request(`pdao-exchange-payment:${jobId}`, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('This job has a payment request open in another window.')
    return action()
  })
}
