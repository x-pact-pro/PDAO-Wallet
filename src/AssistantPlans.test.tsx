import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import AssistantPlans, { AssistantPlansView } from './AssistantPlans'
import type { BillingReadState } from './lib/assistantBilling'

const auth = vi.hoisted(() => ({
  isAuthenticated: false, isLoading: false, user: undefined as { sub: string; iss: string } | undefined,
  getAccessTokenSilently: vi.fn(),
}))
vi.mock('@auth0/auth0-react', () => ({ useAuth0: () => auth }))

describe('normal Plans and usage entry', () => {
  it('renders guests without token access, login, pricing, checkout or a paid gate', () => {
    auth.isAuthenticated = false
    auth.user = undefined
    const authorize = vi.fn()
    const html = renderToStaticMarkup(<AssistantPlans onAuthorize={authorize} />)
    expect(html).toContain('<details class="assistant-plans"><summary>Plans and usage</summary>')
    for (const label of ['Individual prepaid', 'Bundled prepaid', 'Pay per use', 'Free trial quota']) {
      expect(html).toContain(`<dt>${label}</dt>`)
    }
    expect(html).toContain('Commercial pricing is not published.')
    expect(html).toContain('No sign-in is needed')
    expect(html).not.toMatch(/<button|<a |<form|USDC|simulated_active|paidAccess/)
    expect(auth.getAccessTokenSilently).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
  })

  it('does not read or reauthorize on signed-in render, including after a callback', () => {
    auth.isAuthenticated = true
    auth.user = { sub: 'auth0|fixture', iss: 'https://issuer.example/' }
    const authorize = vi.fn()
    const html = renderToStaticMarkup(<AssistantPlans onAuthorize={authorize} />)
    expect(html).toContain('Check account status')
    expect(html).not.toContain('Authorize account status')
    expect(html).not.toContain(auth.user.sub)
    expect(auth.getAccessTokenSilently).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
  })

  it.each([
    ['idle', 'Check account status'],
    ['loading', 'Cancel status check'],
    ['ready', 'No commercial plans or paid allowances are configured.'],
    ['authorize', 'Authorize account status'],
    ['error', 'Retry account status'],
  ] as const)('makes %s truthful without hiding normal Ask/Bots', (phase, label) => {
    const html = renderToStaticMarkup(<AssistantPlansView state={{ owner: 'fixture', phase }}
      onCheck={() => {}} onAuthorize={() => {}} />)
    expect(html).toContain(label)
    expect(html).toContain('Ask and Bots remain available with their current limits.')
    expect(html).not.toMatch(/<a |<form|USDC|simulated_active/)
    if (phase === 'loading') expect(html).toContain('disabled=""')
  })

  it.each([null, 'fixture'])('hides all account actions while Auth0 is loading: %s', owner => {
    const state: BillingReadState = { owner, phase: 'authorize' }
    const html = renderToStaticMarkup(<AssistantPlansView state={state} authLoading
      onCheck={() => {}} onAuthorize={() => {}} />)
    expect(html).toContain('Account loading.')
    expect(html).not.toContain('<button')
  })
})
