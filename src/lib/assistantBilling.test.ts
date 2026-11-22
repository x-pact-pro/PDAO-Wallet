import { afterEach, describe, expect, it, vi } from 'vitest'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN, BillingReadError, createBillingStatusSession,
  parsePublishedBillingStatus, readPublishedBillingStatus, type PublishedBillingStatus } from './assistantBilling'

const status: PublishedBillingStatus = { schemaVersion: 1, mode: 'unconfigured',
  commercialStatus: 'not_configured', paidAccess: false, offers: [], access: [], asOf: '2026-11-22T00:00:00.000Z' }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function fixture(response = () => Promise.resolve(Response.json(status))) {
  const getToken = vi.fn(async () => 'fixture-token')
  const fetchImpl = vi.fn(response)
  const controller = new AbortController()
  const read = () => readPublishedBillingStatus({ origin: BILLING_API_ORIGIN,
    getToken, fetchImpl, signal: controller.signal })
  return { getToken, fetchImpl, controller, read }
}
afterEach(() => vi.useRealTimers())

describe('published billing read', () => {
  it('accepts only the authoritative unconfigured shape and strips unexpected fields', async () => {
    const f = fixture()
    expect(await f.read()).toEqual(status)
    expect(f.getToken).toHaveBeenCalledExactlyOnceWith({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
    expect(f.fetchImpl).toHaveBeenCalledWith(`${BILLING_API_ORIGIN}/v1/billing/status`, expect.objectContaining({
      method: 'GET', cache: 'no-store', redirect: 'error', credentials: 'omit',
      headers: { Authorization: 'Bearer fixture-token', Accept: 'application/json' },
    }))
    expect(f.fetchImpl.mock.calls[0]).toHaveLength(2)
    expect(parsePublishedBillingStatus({ ...status, owner: 'do-not-display', checkout: 'https://example.test' })).toEqual(status)
  })

  it.each([
    null, {}, { ...status, mode: 'simulation' }, { ...status, commercialStatus: 'simulation_only' },
    { ...status, paidAccess: true }, { ...status, offers: [{ price: '1', model: 'bundle_prepaid' }] },
    { ...status, access: [{ status: 'simulated_active' }] }, { ...status, asOf: 'invalid' },
  ])('rejects invalid, paid or simulated status %#', value => {
    expect(() => parsePublishedBillingStatus(value)).toThrow(BillingReadError)
  })

  it.each([undefined, 'http://rhp4rjefsk.execute-api.us-east-1.amazonaws.com',
    `${BILLING_API_ORIGIN}.other.test`, `${BILLING_API_ORIGIN}/`])('pins origin before token access: %s', async origin => {
    const f = fixture()
    await expect(readPublishedBillingStatus({ origin, getToken: f.getToken, fetchImpl: f.fetchImpl,
      signal: f.controller.signal })).rejects.toMatchObject({ code: 'unavailable' })
    expect(f.getToken).not.toHaveBeenCalled()
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it.each([401, 403])('requires another explicit authorization action on HTTP %s', async httpStatus => {
    const f = fixture(async () => Response.json({ error: 'provider-private-text' }, { status: httpStatus }))
    await expect(f.read()).rejects.toMatchObject({ code: 'authorize', message: 'authorize' })
    expect(f.fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each(['login_required', 'consent_required', 'interaction_required'])('surfaces SDK %s without fetching', async error => {
    const f = fixture()
    f.getToken.mockRejectedValue({ error, error_description: 'private-provider-message' })
    await expect(f.read()).rejects.toMatchObject({ code: 'authorize', message: 'authorize' })
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it('sanitizes service errors and does not automatically retry', async () => {
    const f = fixture(async () => new Response('private-service-error', { status: 503 }))
    await expect(f.read()).rejects.toMatchObject({ code: 'unavailable', message: 'unavailable' })
    expect(f.fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('aborts a pending token and never sends its late result', async () => {
    const f = fixture(), token = deferred<string>()
    f.getToken.mockReturnValue(token.promise)
    const pending = f.read()
    f.controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    token.resolve('late-fixture-token')
    await Promise.resolve()
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it('bounds the whole read, including a hung SDK promise', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.getToken.mockReturnValue(new Promise(() => {}))
    const pending = expect(f.read()).rejects.toMatchObject({ code: 'unavailable' })
    await vi.advanceTimersByTimeAsync(12_000)
    await pending
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it('cancels a stalled body reader and rejects oversized bodies without a content length', async () => {
    const cancelled = vi.fn()
    const f = fixture(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"schemaVersion":')) },
      cancel: cancelled,
    }), { headers: { 'content-type': 'application/json' } }))
    const pending = f.read()
    await vi.waitFor(() => expect(f.fetchImpl).toHaveBeenCalledTimes(1))
    f.controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelled).toHaveBeenCalledTimes(1)
    const large = fixture(async () => new Response(' '.repeat(16_385), { headers: { 'content-type': 'application/json' } }))
    await expect(large.read()).rejects.toMatchObject({ code: 'invalid_status' })
  })
})

describe('explicit account read lifecycle', () => {
  it('does no work for guests, owner changes or construction; coalesces double clicks', async () => {
    const pending = deferred<PublishedBillingStatus>()
    const read = vi.fn(() => pending.promise)
    const session = createBillingStatusSession(read)
    await session.check()
    session.setOwner('issuer|alice')
    expect(read).not.toHaveBeenCalled()
    const first = session.check()
    await session.check()
    expect(read).toHaveBeenCalledTimes(1)
    pending.resolve(status)
    await first
    expect(session.getSnapshot()).toEqual({ owner: 'issuer|alice', phase: 'ready', status })
  })

  it.each(['issuer|bob', null])('removes owner data synchronously and discards late results for %s', async owner => {
    const old = deferred<PublishedBillingStatus>()
    const read = vi.fn<(signal: AbortSignal) => Promise<PublishedBillingStatus>>(() => old.promise)
    const session = createBillingStatusSession(read)
    session.setOwner('issuer|alice')
    const pending = session.check()
    session.setOwner(owner)
    expect(read.mock.calls[0][0].aborted).toBe(true)
    expect(session.getSnapshot()).toEqual({ owner, phase: 'idle' })
    old.resolve(status)
    await pending
    expect(session.getSnapshot()).toEqual({ owner, phase: 'idle' })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('cancel/unmount discards failures, permits an explicit retry and never auto-reauthorizes', async () => {
    const old = deferred<PublishedBillingStatus>()
    const read = vi.fn<(signal: AbortSignal) => Promise<PublishedBillingStatus>>()
      .mockReturnValueOnce(old.promise).mockRejectedValueOnce(new BillingReadError('authorize')).mockResolvedValueOnce(status)
    const session = createBillingStatusSession(read)
    session.setOwner('issuer|alice')
    const pending = session.check()
    session.cancel()
    old.reject(new Error('late-private-error'))
    await pending
    expect(session.getSnapshot().phase).toBe('idle')
    await session.check()
    expect(session.getSnapshot().phase).toBe('authorize')
    expect(read).toHaveBeenCalledTimes(2)
    await session.check()
    expect(session.getSnapshot().phase).toBe('ready')
  })

  it('does not retain a previous success after a failed refresh', async () => {
    const session = createBillingStatusSession(vi.fn()
      .mockResolvedValueOnce(status).mockRejectedValueOnce(new Error('private-error')))
    session.setOwner('issuer|alice')
    await session.check()
    await session.check()
    expect(session.getSnapshot()).toEqual({ owner: 'issuer|alice', phase: 'error' })
  })
})
