import { useEffect, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { ArrowRight, Check } from 'lucide-react'
import './CardEarlyAccess.css'

export const CARD_API_AUDIENCE = 'https://wallet.privatedao.org/api'
const walletApiOrigin = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com'

type Enrollment = 'loading' | 'available' | 'joining' | 'enrolled' | 'authorize' | 'error'

export function CardEarlyAccess({ signIn, authEnabled }: { signIn: () => void; authEnabled: boolean }) {
  const { isLoading, isAuthenticated, user, getAccessTokenSilently } = useAuth0()
  const [state, setState] = useState<Enrollment>('loading')
  const [refresh, setRefresh] = useState(0)
  const request = useRef<AbortController | null>(null)

  async function readEnrollment(method: 'GET' | 'POST', signal: AbortSignal) {
    if (window.PDAO_CONFIG.walletApi.origin !== walletApiOrigin) throw new Error('Unknown wallet API')
    const token = await getAccessTokenSilently({ authorizationParams: { audience: CARD_API_AUDIENCE } })
    signal.throwIfAborted()
    const response = await fetch(`${walletApiOrigin}/v1/cards/early-access`, {
      method, signal, cache: 'no-store', redirect: 'error',
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    })
    if (response.status === 401) return 'authorize'
    if (!response.ok) throw new Error('Enrollment unavailable')
    const result = await response.json()
    if (typeof result?.enrolled !== 'boolean' || (method === 'POST' && !result.enrolled)) {
      throw new Error('Enrollment response incomplete')
    }
    return result.enrolled ? 'enrolled' : 'available'
  }

  function handleError(error: unknown, signal: AbortSignal) {
    if (signal.aborted) return
    const code = error && typeof error === 'object' && 'error' in error ? error.error : null
    setState(['consent_required', 'login_required', 'interaction_required', 'missing_refresh_token'].includes(String(code))
      ? 'authorize' : 'error')
  }

  useEffect(() => {
    if (!isAuthenticated || !user?.sub) return
    const controller = new AbortController()
    request.current = controller
    setState('loading')
    void readEnrollment('GET', controller.signal)
      .then(next => { if (!controller.signal.aborted) setState(next) })
      .catch(error => handleError(error, controller.signal))
    return () => { request.current?.abort() }
    // The component is also keyed by the authenticated subject in App.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [getAccessTokenSilently, isAuthenticated, user?.sub, refresh])

  async function join() {
    if (state !== 'available' || !user?.sub) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setState('joining')
    try {
      const next = await readEnrollment('POST', controller.signal)
      if (!controller.signal.aborted) setState(next)
    } catch (error) { handleError(error, controller.signal) }
  }

  return <section className="card-enrollment" aria-label="PrivateDAO card early access">
    <figure>
      <img src={`${import.meta.env.BASE_URL}assets/private-dao-card-concept.webp`}
        alt="PrivateDAO card concept in midnight blue with a brushed metal chip" width="1080" height="720" />
      <figcaption>Concept design · Not issued</figcaption>
    </figure>
    <div className="card-interest">
      <h2>Card early access</h2>
      <p id="card-registration-disclosure">If you register, the wallet saves your interest and registration time under your signed-in account. When you return to Cards, it reads that record to show your status.</p>
      {isLoading ? <p role="status">Checking your account…</p>
        : !isAuthenticated || !user?.sub ? <>
          <button className="button-primary" disabled={!authEnabled} onClick={signIn}>Sign in for early access <ArrowRight size={16} /></button>
          {!authEnabled && <p role="status">Account sign-in is unavailable on this device.</p>}
        </>
        : state === 'enrolled' ? <p className="card-joined" role="status"><Check size={18} /> You’re registered for early access.</p>
        : state === 'authorize' ? <button className="button-primary" onClick={signIn}>Authorize account access <ArrowRight size={16}/></button>
        : state === 'error' ? <><p role="alert">We couldn’t confirm your registration.</p>
          <button className="button-secondary" onClick={() => setRefresh(value => value + 1)}>Check again</button></>
        : <button className="button-primary" aria-describedby="card-registration-disclosure" disabled={state !== 'available'} onClick={() => void join()}>
          {state === 'loading' ? 'Checking registration…' : state === 'joining' ? 'Registering…' : 'Register my interest'}
        </button>}
    </div>
  </section>
}
