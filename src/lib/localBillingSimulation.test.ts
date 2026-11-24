import { afterEach, describe, expect, it, vi } from 'vitest'
import { openTestSession, readTestLedger, savedAttempt, saveAttempt, selectTestAccount, selectedTestAccount, usdc } from './localBillingSimulation'

const origin = 'http://127.0.0.1:5174'
const signal = new AbortController().signal

afterEach(() => vi.unstubAllGlobals())

describe('local fixture transport and recovery', () => {
  it('formats exact USDC terms including fractional unit allowance and large integers', () => {
    expect(['0', '10', '10000', '500000', '1000000', '999999999999999999'].map(usdc)).toEqual([
      '0 USDC', '0.00001 USDC', '0.01 USDC', '0.5 USDC', '1 USDC', '999999999999.999999 USDC',
    ])
  })
  it('keeps saved operation bindings scoped to the selected fixture persona', () => {
    const rows = new Map<string, string>()
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => rows.get(k) ?? null,
      setItem: (k: string, v: string) => rows.set(k, v), removeItem: (k: string) => rows.delete(k) })
    const action = { action: 'checkout', offerId: 'sim.bundle', version: '1', requestId: 'attempt-1' } as const
    selectTestAccount('A'); saveAttempt('A', action)
    selectTestAccount('B')
    expect(selectedTestAccount()).toBe('B')
    expect(savedAttempt('B')).toBeNull()
    expect(savedAttempt('A')).toEqual(action)
    saveAttempt('B', null)
    expect(savedAttempt('A')).toEqual(action)
  })
  it('never sends a fixture token or creates a local session from another origin', async () => {
    vi.stubGlobal('window', { location: { origin: 'https://wallet.example.invalid' } })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await expect(openTestSession('A', signal)).rejects.toThrow('Loopback required')
    await expect(readTestLedger('test', signal)).rejects.toThrow('Loopback required')
    expect(fetch).not.toHaveBeenCalled()
  })
  it('uses only the exact bound action, omits credentials, and refuses commercial or paid status', async () => {
    vi.stubGlobal('window', { location: { origin } })
    const fetch = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ schemaVersion: 1, mode: 'simulation',
      commercialStatus: 'simulation_only', paidAccess: true, offers: [], access: [], asOf: new Date().toISOString() }))
    vi.stubGlobal('fetch', fetch)
    const usage = { action: 'consume', feature: 'ask.text', grantId: 'grant-1', usageId: 'use-1' } as const
    await expect(readTestLedger('test', signal, usage)).rejects.toThrow('Unexpected local ledger')
    const [url, options] = fetch.mock.calls[0]
    expect(url).toBe(`${origin}/__billing-simulation/consume`)
    expect(options).toMatchObject({ credentials: 'omit', mode: 'same-origin', redirect: 'error', cache: 'no-store' })
    expect(JSON.parse(String(options.body))).toEqual({ feature: 'ask.text', grantId: 'grant-1', usageId: 'use-1' })
  })
})
