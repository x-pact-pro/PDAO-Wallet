import { expect, it, vi } from 'vitest'
import { createNativeAuthController } from '../authNative'
import { createExchangeAccountClient, EXCHANGE_ACCOUNT_API, validateCoinbaseLaunch,
  COINBASE_CHROME_RETURN, COINBASE_NATIVE_RETURN, parseCoinbaseConsentMessage,
  parseCoinbaseConsentReturn, parseCoinbaseWebReturn } from './exchangeAccountClient'

const id = '00000000-0000-4000-8000-000000000001'
const scope = 'auth0|synthetic'
const link = `${EXCHANGE_ACCOUNT_API}/v1/exchange/coinbase/launch?id=${id}&ticket=${'a'.repeat(43)}`
const expiresAt = Math.floor(Date.now() / 1000) + 300
it('uses the wallet JWT only on pinned backend requests and resumes an existing owner attempt', async () => {
  const requests: { url: string; options: RequestInit }[] = []
  const client = createExchangeAccountClient({ accountScope: scope,
    getIdentityToken: async () => 'synthetic-identity-token',
    fetchImpl: vi.fn(async (url, options) => {
      requests.push({ url: String(url), options: options! })
      return requests.length === 1
        ? Response.json({ error: 'authorization_in_progress', attemptId: id }, { status: 409 })
        : Response.json({ attemptId: id, status: 'created', expiresAt, launchUrl: link })
    }),
  })
  const result = await client.start(new AbortController().signal)
  expect(result.launchUrl).toBe(link)
  expect(requests.map(item => item.options.method)).toEqual(['POST', 'GET'])
  for (const request of requests) {
    expect(new URL(request.url).origin).toBe(EXCHANGE_ACCOUNT_API)
    expect(request.options.redirect).toBe('error')
    expect(request.options.headers).toMatchObject({ authorization: 'Bearer synthetic-identity-token' })
  }
  expect(requests[0].options.body).toBe('{"surface":"web"}')
  expect(requests[1].options.body).toBeUndefined()
})
it('cannot expose another user snapshot, a statement passed off as authorization, or signing capabilities', async () => {
  const snapshot = { version: 1, id, accountScope: 'auth0|other', provider: 'coinbase', label: 'Coinbase',
    kind: 'authorized-account', canSign: false, canTrade: false,
    importedAt: new Date().toISOString(), asOf: new Date().toISOString(),
    providerAccountId: 'synthetic-provider-owner', holdings: [{ asset: 'BTC', amount: '1', account: 'spot' }] }
  const client = createExchangeAccountClient({ accountScope: scope, getIdentityToken: async () => 'synthetic',
    fetchImpl: async () => Response.json({ attemptId: id, status: 'complete', expiresAt, snapshot }),
  })
  await expect(client.status(id, new AbortController().signal)).rejects.toThrow()
  snapshot.accountScope = scope
  ;(snapshot as { canSign: boolean }).canSign = true
  await expect(client.status(id, new AbortController().signal)).rejects.toThrow()
})
it('never sends a request after account cancellation while an identity token was pending', async () => {
  const control = new AbortController()
  const fetchImpl = vi.fn()
  const client = createExchangeAccountClient({ accountScope: scope, fetchImpl,
    getIdentityToken: async () => { control.abort(); return 'synthetic' },
  })
  await expect(client.start(control.signal)).rejects.toThrow()
  expect(fetchImpl).not.toHaveBeenCalled()
})
it('rejects open redirects, duplicated ticket parameters and external authorization hosts', () => {
  for (const url of [
    link.replace(EXCHANGE_ACCOUNT_API, 'https://evil.example'),
    link + '&ticket=' + 'b'.repeat(43), link + '&returnTo=https://evil.example',
    link.replace('/launch?', '/callback?'), link.replace(id, 'wrong'),
  ]) expect(() => validateCoinbaseLaunch(url, id)).toThrow()
})
it('reports the actual registration error without blocking any local import function', async () => {
  const client = createExchangeAccountClient({ accountScope: scope, getIdentityToken: async () => 'synthetic',
    fetchImpl: async () => Response.json({ error: 'coinbase_registration_required' }, { status: 503 }),
  })
  await expect(client.start(new AbortController().signal)).rejects.toThrow('approved Coinbase OAuth registration')
})
it('binds completion to a wallet JWT and proof, with no Coinbase code/token accepted by the browser', async () => {
  const proof = 'b'.repeat(43), requests: RequestInit[] = []
  const client = createExchangeAccountClient({ accountScope: scope, getIdentityToken: async () => 'synthetic-owner',
    fetchImpl: async (_url, options) => {
      requests.push(options!)
      return Response.json(requests.length === 1 ? { completed: true } : { attemptId: id, status: 'processing', expiresAt })
    },
  })
  await client.complete(id, proof, new AbortController().signal)
  expect(requests[0].body).toBe(JSON.stringify({ proof }))
  expect(requests[0].headers).toMatchObject({ authorization: 'Bearer synthetic-owner' })
  expect(requests.map(value => value.method)).toEqual(['POST', 'GET'])
  await expect(client.complete(id, 'invalid-code', new AbortController().signal)).rejects.toThrow('Invalid consent return')
  expect(requests).toHaveLength(2)
})
it.each([COINBASE_NATIVE_RETURN, COINBASE_CHROME_RETURN])('only consumes the pinned dedicated consent fields for %s', target => {
  const proof = 'b'.repeat(43)
  const good = `${target}?pdao_cex_attempt=${id}&pdao_cex_proof=${proof}`
  expect(parseCoinbaseConsentReturn(good, target)).toEqual({ attemptId: id, proof })
  for (const url of ['bad', good + '&code=oauth', good + '&state=oauth', good + '&error=denial',
    good + '#fragment', good + '&pdao_cex_proof=' + proof, good.replace('/callback?', '/different?'),
    `${target}?code=synthetic&state=synthetic`]) {
    if (url !== good) expect(parseCoinbaseConsentReturn(url, target)).toBeNull()
  }
  expect(parseCoinbaseConsentReturn(good.replace(new URL(target).host, 'evil.example'), target)).toBeNull()
})
it('requires both the known API origin and actual opened popup for consent messages', () => {
  const popup = {} as Window
  const data = { type: 'pdao-coinbase-complete', attemptId: id, proof: 'b'.repeat(43) }
  expect(parseCoinbaseConsentMessage({ origin: EXCHANGE_ACCOUNT_API, source: popup, data }, popup))
    .toEqual({ attemptId: id, proof: data.proof })
  for (const event of [
    { origin: 'https://evil.example', source: popup, data },
    { origin: EXCHANGE_ACCOUNT_API, source: {} as Window, data },
    { origin: EXCHANGE_ACCOUNT_API, source: popup, data: { ...data, proof: 'wrong' } },
  ]) expect(parseCoinbaseConsentMessage(event, popup)).toBeNull()
})
it.each(['https://pdaowallet.com', 'https://www.pdaowallet.com'])(
  'web fallback accepts only the pinned %s origin fragment without mixing normal auth queries', origin => {
  const link = `${origin}/#pdao_cex_attempt=${id}&pdao_cex_proof=${'b'.repeat(43)}`
  expect(parseCoinbaseWebReturn(link, origin)).toEqual({ attemptId: id, proof: 'b'.repeat(43) })
  for (const url of [link.replace(origin, 'https://evil.example'), link.replace('/#', '/?code=oauth#'),
    link.replace('/#', '/path#'), link + '&state=oauth']) expect(parseCoinbaseWebReturn(url, origin)).toBeNull()
  expect(parseCoinbaseWebReturn(link, 'https://wallet.privatedao.org')).toBeNull()
})
it('the real native Auth0 controller leaves Coinbase consent returns and its own pending SDK transaction separate', async () => {
  const callback = vi.fn(), reportError = vi.fn(), closeBrowser = vi.fn()
  const controller = createNativeAuthController({ redirectUri: COINBASE_NATIVE_RETURN,
    openBrowser: async () => {}, closeBrowser, reportError })
  await controller.openUrl('https://auth.example/authorize?state=synthetic-auth0-state')
  await controller.handleUrl(`${COINBASE_NATIVE_RETURN}?pdao_cex_attempt=${id}&pdao_cex_proof=${'b'.repeat(43)}`, callback)
  expect(callback).not.toHaveBeenCalled()
  expect(reportError).not.toHaveBeenCalled(); expect(closeBrowser).not.toHaveBeenCalled()
  const expected = `${COINBASE_NATIVE_RETURN}?code=synthetic-auth0-code&state=synthetic-auth0-state`
  await controller.handleUrl(expected, callback)
  expect(callback).toHaveBeenCalledExactlyOnceWith(expected)
})
