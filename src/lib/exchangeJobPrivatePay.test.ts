import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createJobPrivatePayClient, ExpiredPrivateJobQuote, inspectJobChallenge, loadPrivatePayJobs, newPrivatePayJob, storePrivatePayJob, type JobPurchase, type JobService } from './exchangeJobPrivatePay'
import { canonical, PRIVATEPAY_NETWORK, PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC, PRIVATEPAY_VALIDATOR } from './privatepay'

const service: JobService = { id: 'verify.deep', title: 'Deep Verify', kind: 'paid' }
const payer = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'
const merchant = '2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL'
const signal = new AbortController().signal
const jobId = 'job_Fixture-01', paymentId = 'a'.repeat(64)
const resource = `${PRIVATEPAY_ORIGIN}/api/jobs/${jobId}/privatepay`
const requestId = `pp_${createHash('sha256').update(canonical({ resource, providerId: service.id, amount: '550000', nonce: null })).digest('hex').slice(0, 32)}`
const reserved = () => newPrivatePayJob(service, payer, '{"fixture":true}')
const bound = (): JobPurchase => ({ ...reserved(), jobId, requestId, paymentId })
const header = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')
const expiredChallenge = () => ({
  x402Version: 2, resource: { url: resource }, accepts: [{ scheme: 'exact-magicblock', asset: PRIVATEPAY_USDC, network: PRIVATEPAY_NETWORK,
    payTo: merchant, amount: '550000', maxTimeoutSeconds: 300, extra: { resource, payer, paymentId, merchantId: merchant,
      validator: PRIVATEPAY_VALIDATOR, cluster: 'mainnet-private', settlement: 'ephemeral-rollup', paymentFlow: 'upfront',
      assetTransferMethod: 'delegated-spl', expiresAt: new Date(0).toISOString(), transaction: '', recentBlockhash: payer, lastValidBlockHeight: 1234 } }],
})
function wrap(challenge: ReturnType<typeof expiredChallenge>) {
  return { status: 402, data: { job_id: jobId, request_id: requestId, payment_required: challenge }, required: header(challenge) }
}
function memoryStorage(): Storage {
  const data = new Map<string, string>()
  return { get length() { return data.size }, clear: () => data.clear(), key: i => [...data.keys()][i] ?? null,
    getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v) }, removeItem: k => { data.delete(k) } }
}
describe('job-specific PrivatePAY', () => {
  it('requires the correct marker for each paid rail before a checkout', async () => {
    const fetcher = vi.fn(async () => Response.json({ version: 1, scope: 'privatepay' }))
    const client = createJobPrivatePayClient(fetcher)
    await expect(client.capability({ id: 'external.agent_fixture_commerce.paid_read', title: 'Seller', kind: 'paid', seller: true }, signal)).rejects.toThrow('Hosted seller')
    expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledWith(`${PRIVATEPAY_ORIGIN}/api/external/jobs/privatepay/idempotency`, expect.objectContaining({ method: 'GET' }))
    expect(() => newPrivatePayJob({ ...service, id: 'privatepay.x402' }, payer, '{}')).toThrow()
  })
  it('recovers the same key/body and pins the body and header of the original 402', async () => {
    const challenge = expiredChallenge()
    const fetcher = vi.fn(async () => Response.json(wrap(challenge).data, { status: 402, headers: { 'PAYMENT-REQUIRED': header(challenge) } }))
    const job = reserved(), client = createJobPrivatePayClient(fetcher)
    const saved = await client.start(service, job, '{"fixture":true}', signal)
    expect(saved.challengeHash).toMatch(/^[0-9a-f]{64}$/)
    expect(fetcher).toHaveBeenCalledWith(`${PRIVATEPAY_ORIGIN}/api/jobs`, expect.objectContaining({ method: 'POST', headers: new Headers({ accept: 'application/json', 'Content-Type': 'application/json', 'Idempotency-Key': job.token }),
      body: canonical({ service_id: service.id, input: { fixture: true }, payment_mode: 'privatepay', payer }) }))
    await expect(client.start(service, job, '{"fixture":false}', signal)).rejects.toThrow('original service input')
    challenge.accepts[0]!.extra.lastValidBlockHeight++
    await expect(inspectJobChallenge(saved, merchant, wrap(challenge), 'guest', Date.now())).rejects.toThrow('different terms')
    await expect(client.start(service, saved, '{"fixture":true}', signal)).rejects.toThrow('different terms')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it.each(['service', 'payer', 'resource', 'network', 'mint', 'merchant', 'amount', 'header'] as const)('rejects a changed %s before offering signing', async changed => {
    const challenge = expiredChallenge(), item = challenge.accepts[0]!, job = bound()
    if (changed === 'payer') item.extra.payer = merchant
    if (changed === 'resource') challenge.resource.url += '/other'
    if (changed === 'network') item.network = 'solana:devnet'
    if (changed === 'mint') item.asset = payer
    if (changed === 'merchant') item.payTo = payer
    if (changed === 'amount') item.amount = '550001'
    const wire = wrap(challenge)
    if (changed === 'header') wire.required = header({ x402Version: 2 })
    const target = changed === 'service' ? { ...job, serviceId: 'risk.score' } : job
    await expect(inspectJobChallenge(target, merchant, wire, 'guest', Date.now())).rejects.toThrow('different terms')
  })
  it('permits a new explicit reservation only after unsigned expiry while keeping the original record', async () => {
    const storage = memoryStorage(), job = bound(), second = reserved()
    storePrivatePayJob(storage, 'guest', service, undefined, job)
    expect(() => storePrivatePayJob(storage, 'guest', service, undefined, second)).toThrow('Another window')
    await expect(inspectJobChallenge(job, merchant, wrap(expiredChallenge()), 'guest', Date.now())).rejects.toBeInstanceOf(ExpiredPrivateJobQuote)
    const client = createJobPrivatePayClient(async () => Response.json({ job_id: jobId, request_id: requestId, code: 'JOB_QUOTE_EXPIRED' }, { status: 410 }))
    const expired = await client.start(service, job, '{"fixture":true}', signal)
    expect(expired.expired).toBe(true)
    storePrivatePayJob(storage, 'guest', service, job, expired)
    storePrivatePayJob(storage, 'guest', service, undefined, second)
    expect(loadPrivatePayJobs(storage, 'guest', service)).toEqual([second, expired])
    expect(() => storePrivatePayJob(storage, 'guest', service, job, job)).toThrow('Another window')
    expect(loadPrivatePayJobs(storage, 'other', service)).toEqual([])
    await expect(client.start(service, { ...job, submitted: true }, '{"fixture":true}', signal)).rejects.toThrow()
  })
  it('resumes an advanced keyed creation through the public original job, without requesting proof', async () => {
    const fetcher = vi.fn(async () => Response.json({ job_id: jobId, id: jobId, status: 'running', payment_mode: 'privatepay' }, { status: 202 }))
    const client = createJobPrivatePayClient(fetcher)
    const job = await client.start(service, reserved(), '{"fixture":true}', signal)
    expect(job).toMatchObject({ jobId, observeOnly: true })
    await expect(client.review(job, 'guest', signal)).rejects.toThrow('original job')
    expect(fetcher).toHaveBeenCalledOnce()
  })
  it('retains an unresolved provider 202 without a payment ID or a verified payment claim', async () => {
    const client = createJobPrivatePayClient(async () => Response.json({ code: 'PRIVATEPAY_CHECKOUT_PENDING', job_id: jobId, request_id: requestId }, { status: 202 }))
    const job = await client.start(service, reserved(), '{"fixture":true}', signal)
    expect(job).toMatchObject({ jobId, requestId, submitted: false })
    expect(job.paymentId).toBeUndefined()
  })
  it('releases a pre-job validation rejection so the buyer can correct the input but retains ambiguous provider failures', async () => {
    const reservedJob = reserved(), store = memoryStorage()
    const rejected = { error: 'request_failed', message: 'public GitHub repository URL is required' }
    const create = (data: object, status: number) => createJobPrivatePayClient(async () => Response.json(data, { status })).start(service, reservedJob, '{"fixture":true}', signal)
    storePrivatePayJob(store, 'guest', service, undefined, reservedJob)
    await expect(create({ ...rejected, code: 'PRIVATEPAY_CHECKOUT_REJECTED', provider_status: 400 }, 400)).rejects.toThrow()
    await expect(create(rejected, 502)).rejects.toThrow()
    expect(() => storePrivatePayJob(store, 'guest', service, undefined, reserved())).toThrow('Another window')
    const terminal = await create(rejected, 400)
    expect(terminal.rejected).toBe(true)
    storePrivatePayJob(store, 'guest', service, reservedJob, terminal)
    const corrected = newPrivatePayJob(service, payer, '{"fixture":"corrected"}')
    storePrivatePayJob(store, 'guest', service, undefined, corrected)
    expect(loadPrivatePayJobs(store, 'guest', service)).toEqual([corrected, terminal])
  })
  it('accepts only the verified redacted receipt linked by the original job', async () => {
    const receiptId = 'rvr_' + 'b'.repeat(32)
    const fetcher = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith(`/jobs/${jobId}`) ?
      Response.json({ id: jobId, status: 'completed', payment_mode: 'privatepay', receipt_id: receiptId }) :
      Response.json({ receipt_id: 'rvr_' + 'c'.repeat(32), status: 'VERIFIED', payment_mode: 'privatepay', service: 'privatepay.x402', job_id: null }))
    const observation = await createJobPrivatePayClient(fetcher).observe(bound(), signal)
    expect(observation).toEqual({ status: 'completed', paymentVerified: false })
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([`${PRIVATEPAY_ORIGIN}/api/jobs/${jobId}`, `${PRIVATEPAY_ORIGIN}/api/receipts/${receiptId}`])
  })
})
