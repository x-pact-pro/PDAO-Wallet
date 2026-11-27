import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { bundleWalletBackend } from '../../scripts/lib/bundle-wallet-backend.mjs'
import { BILLING_API_AUDIENCE, BILLING_API_ORIGIN, readPublishedBillingStatus } from '../../src/lib/assistantBilling'

const nodeRequire = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../../', import.meta.url))
const template = JSON.parse(execFileSync(process.execPath, [
  'scripts/render-cloudformation.mjs', 'infra/stacks/pdao-wallet-beta-backend.template.json',
], { cwd: root, encoding: 'utf8' }))
const lambda = Object.values(template.Resources).find((r: any) => r.Type === 'AWS::Lambda::Function') as any
const source = bundleWalletBackend(join(root, 'backend/wallet/handler.cjs'))
const issuer = 'https://issuer.example/'
const walletWindow = { PDAO_CONFIG: { auth0: { clientId: '', nativeClientId: '' } } }
runInNewContext(readFileSync(join(root, 'public/pdao-config.js'), 'utf8'), { window: walletWindow })
const { clientId: webClient, nativeClientId: nativeClient } = walletWindow.PDAO_CONFIG.auth0

function packaged(env = {}) {
  const io = vi.fn(() => { throw new Error('Network/database access forbidden in this test') })
  class DynamoDBClient { send = io }
  class PutItemCommand {}
  class GetItemCommand {}
  const exports: any = {}
  runInNewContext(source, {
    exports, Buffer, URL, AbortSignal, Date, fetch: io, console: { info: vi.fn(), error: vi.fn() },
    process: { env: { ...lambda.Properties.Environment.Variables, AUTH_ISSUER: issuer,
      AUTH_ISSUER_ALIASES: '', ...env } },
    require: (name: string) => {
      if (name === 'node:crypto') return nodeRequire(name)
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient, PutItemCommand, GetItemCommand }
      throw new Error('Unexpected dependency: ' + name)
    },
  })
  return { handler: exports.handler, io }
}
function event(overrides = {}, method = 'GET', path = '/v1/billing/status') {
  return { rawPath: path,
    // Headers and body are deliberately hostile fixtures, never authority.
    headers: { authorization: 'Bearer not-a-real-token' },
    body: JSON.stringify({ paidAccess: true, mode: 'simulation', owner: 'another-owner', testGrant: true }),
    requestContext: { http: { method }, authorizer: { jwt: { claims: {
      iss: issuer, aud: BILLING_API_AUDIENCE, azp: webClient, sub: 'auth0|fixture-owner',
      exp: String(Math.floor(Date.now() / 1000) + 300), ...overrides,
    } } } } }
}

describe('actual one-file Lambda billing route', () => {
  it('inlines only the reviewed billing contract, never simulation grants or persistence', () => {
    expect(source).toContain('function unconfiguredBillingStatus(')
    expect(source).not.toMatch(/require\(['"]\.\.?\//)
    expect(source).not.toMatch(/createBillingService|dispatchLocal|simulateSettlement|BILLING_SIM_V1|sim\.bundle/)
    expect(source).not.toContain('__PDAO_SOURCE_FILE__')
    expect(lambda.Properties.Environment.Variables.AUTH_AUDIENCE).toBe(BILLING_API_AUDIENCE)
    expect(lambda.Properties.Environment.Variables.BILLING_HUMAN_CLIENT_IDS.split(',').sort())
      .toEqual([webClient, nativeClient].sort())
    const routes = Object.values(template.Resources).filter((r: any) =>
      r.Type === 'AWS::ApiGatewayV2::Route' && r.Properties.RouteKey.includes('/billing/')) as any[]
    expect(routes).toHaveLength(1)
    expect(routes[0].Properties).toEqual({
      ...template.Resources.GetCardEarlyAccessRoute.Properties, RouteKey: 'GET /v1/billing/status',
    })
    expect(routes[0].Properties.AuthorizationType).toBe('JWT')
  })

  it.each([
    { iss: 'https://other.example/' }, { iss: issuer.slice(0, -1) },
    { aud: 'https://other.example/api' }, { aud: `${BILLING_API_AUDIENCE}.other` },
    { exp: '0' }, { exp: 'NaN' }, { sub: '' }, { sub: '   ' },
    { sub: 'fixture@clients' }, { gty: 'client-credentials' },
    { azp: undefined }, { azp: null, client_id: webClient }, { azp: '', client_id: nativeClient },
    { azp: 'service-client', sub: 'agent-id-with-no-client-suffix' },
    { azp: undefined, client_id: 'service-client', sub: 'agent-id-with-no-client-suffix' },
    { azp: webClient, client_id: nativeClient }, { azp: webClient, client_id: null },
    { azp: undefined, client_id: nativeClient, sub: nativeClient }, { gty: 'client_credentials' },
    { sub_profile: 'ai_agent' }, { sub_profile: 'service' }, { sub_profile: 'browser_app' },
    { sub_profile: 'user', act: { sub: 'delegated-actor' } },
  ])('rejects wrong verified-authorizer bindings %# before any IO', async claims => {
    const p = packaged()
    expect((await p.handler(event(claims))).statusCode).toBe(401)
    expect(p.io).not.toHaveBeenCalled()
  })

  it.each([webClient, nativeClient])('accepts the verified public client in either Auth0 profile', async id => {
    const p = packaged()
    for (const claims of [{ azp: id }, { azp: undefined, client_id: id }, { azp: id, client_id: id, sub_profile: 'user' }]) {
      const response = await p.handler(event(claims))
      expect(response.statusCode).toBe(200)
      expect(JSON.parse(response.body)).toMatchObject({ paidAccess: false, access: [], offers: [] })
    }
    expect(p.io).not.toHaveBeenCalled()
  })

  it('does not turn bearer text, a forged body, or absent JWT claims into an owner', async () => {
    const p = packaged(), request: any = event()
    delete request.requestContext.authorizer
    expect((await p.handler(request)).statusCode).toBe(401)
    expect(p.io).not.toHaveBeenCalled()
  })

  it.each([BILLING_API_AUDIENCE, [BILLING_API_AUDIENCE, 'https://issuer.example/userinfo'],
    `${BILLING_API_AUDIENCE} https://issuer.example/userinfo`])('supports verified audience representation %#', async aud => {
    const p = packaged({ BILLING_MODE: 'simulation', NODE_ENV: 'production', BILLING_PAID_ACCESS: 'true' })
    for (const sub of ['auth0|alice', 'google-oauth2|bob']) {
      const response = await p.handler(event({ aud, sub }))
      expect(response.statusCode).toBe(200)
      expect(response.headers['cache-control']).toBe('no-store')
      const body = JSON.parse(response.body)
      expect(body).toEqual({ schemaVersion: 1, mode: 'unconfigured', commercialStatus: 'not_configured',
        paidAccess: false, offers: [], access: [], asOf: expect.any(String) })
      expect(Number.isFinite(Date.parse(body.asOf))).toBe(true)
      expect(response.body).not.toContain(sub)
    }
    expect(p.io).not.toHaveBeenCalled()
  })

  it.each(['/v1/billing/status', '/v1/billing/orders', '/v1/billing/trial', '/v1/billing/simulate-settlement',
    '/v1/billing/test-grant'])('exposes no write/grant route: %s', async path => {
    const p = packaged()
    expect((await p.handler(event({}, 'POST', path))).statusCode).toBe(404)
    expect(p.io).not.toHaveBeenCalled()
  })

  it('returns unavailable for missing server auth configuration', async () => {
    const p = packaged({ AUTH_ISSUER: '' })
    expect((await p.handler(event())).statusCode).toBe(503)
    expect(p.io).not.toHaveBeenCalled()
  })

  it.each(['', `${webClient},`])('rejects incomplete public client configuration', async ids => {
    const p = packaged({ BILLING_HUMAN_CLIENT_IDS: ids })
    expect((await p.handler(event())).statusCode).toBe(503)
    expect(p.io).not.toHaveBeenCalled()
  })

  it('passes an explicit client account read through the real packaged handler without network', async () => {
    const p = packaged()
    const getToken = vi.fn(async () => 'synthetic-authorizer-fixture')
    const fetchImpl = vi.fn(async (url: any, options?: RequestInit) => {
      expect(url).toBe(`${BILLING_API_ORIGIN}/v1/billing/status`)
      expect(options?.headers).toHaveProperty('Authorization', 'Bearer synthetic-authorizer-fixture')
      // Gateway signature validation is represented by this synthetic verified
      // authorizer event. No fixture token is a real Auth0 token.
      const result = await p.handler(event())
      return new Response(result.body, { status: result.statusCode, headers: result.headers })
    })
    const result = await readPublishedBillingStatus({ origin: BILLING_API_ORIGIN, getToken, fetchImpl,
      signal: new AbortController().signal })
    expect(result).toMatchObject({ mode: 'unconfigured', paidAccess: false, offers: [], access: [] })
    expect(getToken).toHaveBeenCalledExactlyOnceWith({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(p.io).not.toHaveBeenCalled()
  })
})

describe('scoped Lambda import allowlist', () => {
  it.each(['../outside.cjs', './escape.cjs', '/tmp/unapproved-module.cjs', 'unapproved-package'])(
    'rejects unapproved imports and symlink escapes: %s', child => {
      const temporary = mkdtempSync(join(tmpdir(), 'pdao-billing-package-'))
      try {
        mkdirSync(join(temporary, 'source'))
        writeFileSync(join(temporary, 'outside.cjs'), 'module.exports = {}')
        symlinkSync(join(temporary, 'outside.cjs'), join(temporary, 'source/escape.cjs'))
        const entry = join(temporary, 'source/handler.cjs')
        writeFileSync(entry, `require(${JSON.stringify(child)})`)
        expect(() => bundleWalletBackend(entry)).toThrow(/allowlist|Unapproved/)
      } finally { rmSync(temporary, { recursive: true, force: true }) }
    })

  it('rejects computed imports instead of leaving them unresolved in deployment', () => {
    const temporary = mkdtempSync(join(tmpdir(), 'pdao-billing-package-'))
    try {
      const entry = join(temporary, 'handler.cjs')
      writeFileSync(entry, "require('./' + process.env.MODULE)")
      expect(() => bundleWalletBackend(entry)).toThrow(/static string literals/)
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })
})
