import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import AssistantVoice from './AssistantVoice'

const auth = vi.hoisted(() => ({
  isAuthenticated: false, isLoading: false, user: undefined as { sub: string; iss: string } | undefined,
  getAccessTokenSilently: vi.fn(),
}))
vi.mock('@auth0/auth0-react', () => ({ useAuth0: () => auth }))
const microphone = vi.fn()
const network = vi.fn(() => { throw new Error('No networking in render fixture') })
beforeEach(() => {
  auth.isAuthenticated = false
  auth.isLoading = false
  auth.user = undefined
  auth.getAccessTokenSilently.mockClear()
  microphone.mockClear()
  network.mockClear()
  vi.stubGlobal('window', {
    PDAO_CONFIG: { voice: { origin: 'https://voice.privatedao.org' } },
    location: { origin: 'https://wallet.privatedao.org' }, AudioContext: class {},
  })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: microphone } })
  vi.stubGlobal('fetch', network)
  vi.stubGlobal('AudioWorkletNode', class {})
  vi.stubGlobal('WebSocket', class {})
})
afterEach(() => {
  expect(microphone).not.toHaveBeenCalled()
  expect(network).not.toHaveBeenCalled()
  expect(auth.getAccessTokenSilently).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})

it.each(['', 'https://other.example'])('the real entry does not request sign-in or fall back when endpoint is %s', origin => {
  window.PDAO_CONFIG.voice = { origin }
  const signIn = vi.fn()
  const html = renderToStaticMarkup(<AssistantVoice role="ask" scopeKey="guest" researchActive={false} onSignIn={signIn} />)
  expect(html).toContain('Direct voice is not configured in this release')
  expect(html).not.toContain('<button')
  expect(html).not.toMatch(/Google|device speech|Conversation details|Dictate/)
  expect(signIn).not.toHaveBeenCalled()
})
it('exposes only explicit sign-in for a guest and unavailable sign-in when no callback exists', () => {
  expect(renderToStaticMarkup(<AssistantVoice role="bot" scopeKey="guest" researchActive={false} onSignIn={() => {}} />))
    .toContain('>Sign in for Talk</button>')
  expect(renderToStaticMarkup(<AssistantVoice role="bot" scopeKey="guest" researchActive={false} />))
    .toContain('Sign-in for Talk is unavailable in this release')
})
it.each(['ask', 'bot'] as const)('the authenticated %s entry offers direct Talk but never starts on render', role => {
  auth.isAuthenticated = true
  auth.user = { sub: 'auth0|synthetic-owner', iss: 'https://fixture.invalid/' }
  const html = renderToStaticMarkup(<AssistantVoice role={role} scopeKey="fixture" researchActive={false} />)
  expect(html).toContain('>Talk</button>')
  expect(html).not.toContain('Sign in for Talk')
  expect(html).not.toContain(auth.user.sub)
})
it('never advertises Talk before identity resolves or when direct speech cannot serve the selected mode', () => {
  auth.isAuthenticated = true
  auth.isLoading = true
  auth.user = { sub: 'auth0|synthetic-owner', iss: 'https://fixture.invalid/' }
  expect(renderToStaticMarkup(<AssistantVoice role="ask" scopeKey="fixture" researchActive={false} />))
    .not.toContain('>Talk</button>')
  auth.isLoading = false
  expect(renderToStaticMarkup(<AssistantVoice role="ask" scopeKey="fixture" researchActive language="en-US" />))
    .toContain('Turn off Search the web')
  expect(renderToStaticMarkup(<AssistantVoice role="ask" scopeKey="fixture" researchActive={false} language="ar-EG" />))
    .toContain('Choose a supported Talk language')
})
