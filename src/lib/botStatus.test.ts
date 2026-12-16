import { describe, expect, it, vi } from 'vitest'
import {
  botStatusFailureLabel, privatePaySetupLabel, projectBotRoutes, projectBotTradingStatus,
  readExchangeCatalog, readPrivatePayAutopilot,
} from './botStatus'

const enabledAutopilot = {
  enabled: true,
  configured: true,
  storage_available: true,
  blockers: [],
  custody: 'delegated_agent_session_key',
  reusable_x402_credentials: false,
}

const solana = 'solana-mainnet-beta'
const base = 'base-mainnet'

describe('PrivatePAY Autopilot status', () => {
  it('labels setup readiness without claiming a payment was executed', () => {
    expect(privatePaySetupLabel({ state: 'loading' })).toBe('Checking PrivatePAY setup…')
    expect(privatePaySetupLabel({
      state: 'ready', value: { enabled: true, configured: true, storage_available: true, blockers: [] },
    })).toBe('Configuration ready')
    expect(privatePaySetupLabel({
      state: 'ready', value: { enabled: false, configured: false, storage_available: true, blockers: ['disabled'] },
    })).toBe('Configuration incomplete')
    expect(privatePaySetupLabel({ state: 'unavailable', reason: 'http', status: 503 })).toBe('Could not complete the request. Try again.')
  })

  it('keeps infrastructure names and response codes out of customer-facing status copy', () => {
    const labels = [
      botStatusFailureLabel({ state: 'unavailable', reason: 'network' }),
      botStatusFailureLabel({ state: 'unavailable', reason: 'permission', status: 403 }),
      botStatusFailureLabel({ state: 'unavailable', reason: 'http', status: 503 }),
      botStatusFailureLabel({ state: 'unavailable', reason: 'schema' }),
      botStatusFailureLabel({ state: 'unavailable', reason: 'unsupported' }),
      botStatusFailureLabel({ state: 'unavailable', reason: 'network-mismatch' }),
    ]
    for (const label of labels) expect(label).not.toMatch(/Agent Exchange|HTTP|RPC|MongoDB|Descope|Auth0/)
  })

  it('reads the public GET without credentials and does not infer trading or operational status', async () => {
    const fetcher = vi.fn(async () => Response.json(enabledAutopilot))
    expect(await readPrivatePayAutopilot({ fetcher })).toEqual({
      state: 'ready',
      value: { enabled: true, configured: true, storage_available: true, blockers: [] },
    })
    expect(fetcher).toHaveBeenCalledWith(
      'https://agent.pdaowallet.com/api/privatepay/autopilot/status',
      expect.objectContaining({ method: 'GET', credentials: 'omit', redirect: 'error' }),
    )
    expect(projectBotTradingStatus('Solana Mainnet').execution).toBe('local-configuration-only')
  })

  it.each([
    { enabled: false, configured: false, storage_available: true, blockers: ['explicit autopilot activation is disabled'] },
    { enabled: false, configured: true, storage_available: false, blockers: ['Account storage is unavailable'] },
  ])('keeps disabled or missing-storage status and blockers', async status => {
    const fetcher = vi.fn(async () => Response.json(status))
    expect(await readPrivatePayAutopilot({ fetcher })).toEqual({ state: 'ready', value: status })
  })

  it.each([
    { enabled: true, operational: true, activation_blockers: [] },
    { ...enabledAutopilot, storage_available: false },
    { ...enabledAutopilot, blockers: [false] },
    { ...enabledAutopilot, blockers: ['Cannot activate'] },
  ])('rejects missing, contradictory or malformed status data', async status => {
    const fetcher = vi.fn(async () => Response.json(status))
    expect(await readPrivatePayAutopilot({ fetcher })).toEqual({ state: 'unavailable', reason: 'schema' })
  })

  it('distinguishes malformed JSON from transport failure', async () => {
    const invalidJson = vi.fn(async () => new Response('<html>'))
    const rejected = vi.fn(async () => { throw new TypeError('network failure') })
    expect(await readPrivatePayAutopilot({ fetcher: invalidJson })).toEqual({ state: 'unavailable', reason: 'schema' })
    expect(await readPrivatePayAutopilot({ fetcher: rejected })).toEqual({ state: 'unavailable', reason: 'network' })
  })

  it.each([401, 403, 404, 503])('preserves HTTP %s without trusting the body', async status => {
    const fetcher = vi.fn(async () => Response.json(enabledAutopilot, { status }))
    expect(await readPrivatePayAutopilot({ fetcher })).toEqual({
      state: 'unavailable', reason: status === 401 || status === 403 ? 'permission' : 'http', status,
    })
  })
})

describe('Bot catalog routes', () => {
  it('keeps explicit status and filters by target network and supported research route', async () => {
    const quote = { id: 'swap.quote', status: 'Mainnet Live · quote-only', supported_target_networks: [solana, base] }
    const research = { id: 'research.asset', status: 'Implementation', supported_target_networks: [base] }
    const services = [
      quote,
      research,
      { id: 'research.wallet', status: 'Disabled by operator', title: 'Live wallet research', supported_target_networks: [base] },
      { id: 'risk.score', status: 'Mainnet Read-only', supported_target_networks: [], payment_network: solana },
      { id: 'privatepay.x402', status: 'Mainnet Live · x402', supported_target_networks: [solana] },
      { id: 'external.other.market', status: 'active', title: 'Market research', network: solana },
    ]
    const catalog = await readExchangeCatalog({ fetcher: vi.fn(async () => Response.json({ services })) })
    expect(projectBotRoutes(catalog, 'Solana Mainnet')).toEqual({ state: 'ready', value: [quote] })
    expect(projectBotRoutes(catalog, 'Base')).toEqual({ state: 'ready', value: [quote, research] })
    expect(projectBotRoutes(catalog, 'Ethereum')).toEqual({ state: 'ready', value: [] })
    expect(projectBotRoutes(catalog, 'solana-devnet')).toEqual({ state: 'unavailable', reason: 'network-mismatch' })
  })

  it('keeps an explicit empty catalog distinct from an invalid or forbidden catalog', async () => {
    for (const body of [{ services: [] }, []]) {
      const empty = await readExchangeCatalog({ fetcher: vi.fn(async () => Response.json(body)) })
      expect(projectBotRoutes(empty, 'Base')).toEqual({ state: 'ready', value: [] })
    }
    const research = { id: 'research.asset', status: 'Implementation', supported_target_networks: [base] }
    for (const body of [
      {},
      { services: [{ id: 'research.asset' }] },
      { services: [{ id: 'research.asset', status: 'Implementation', payment_network: base }] },
      { services: [research, research] },
    ]) {
      const malformed = await readExchangeCatalog({ fetcher: vi.fn(async () => Response.json(body)) })
      expect(projectBotRoutes(malformed, 'Base')).toEqual({ state: 'unavailable', reason: 'schema' })
    }
    const forbidden = await readExchangeCatalog({ fetcher: vi.fn(async () => new Response(null, { status: 403 })) })
    expect(projectBotRoutes(forbidden, 'Base')).toEqual({ state: 'unavailable', reason: 'permission', status: 403 })
  })
})

describe('Remote trading telemetry projection', () => {
  it('distinguishes no route from explicit zero and preserves the selected network', () => {
    expect(projectBotTradingStatus('Base')).toEqual({
      network: { id: base, label: 'Base Mainnet' },
      execution: 'local-configuration-only',
      positions: { state: 'unavailable', reason: 'unsupported' },
      fills: { state: 'unavailable', reason: 'unsupported' },
    })
    expect(projectBotTradingStatus('Base', {
      positions: { state: 'ready', value: { network: base, count: 0 } },
    }).positions).toEqual({ state: 'ready', value: 0 })
  })

  it('rejects cross-network counts and preserves permission and schema errors independently', () => {
    const status = projectBotTradingStatus('Base', {
      positions: { state: 'ready', value: { network: solana, count: 0 } },
      fills: { state: 'unavailable', reason: 'permission', status: 403 },
    })
    expect(status.positions).toEqual({ state: 'unavailable', reason: 'network-mismatch' })
    expect(status.fills).toEqual({ state: 'unavailable', reason: 'permission', status: 403 })
    expect(projectBotTradingStatus('Base', {
      fills: { state: 'ready', value: { network: base, count: -1 } },
    }).fills).toEqual({ state: 'unavailable', reason: 'schema' })
  })
})
