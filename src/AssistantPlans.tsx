import { useAuth0 } from '@auth0/auth0-react'
import { lazy, Suspense, useEffect, useMemo, useSyncExternalStore } from 'react'
import { createBillingStatusSession, readPublishedBillingStatus, type BillingReadState } from './lib/assistantBilling'
import './AssistantPlans.css'

const LocalBilling = import.meta.env.DEV && import.meta.env.PDAO_LOCAL_BILLING === '1'
  ? lazy(() => import('./BillingSimulation')) : null

const planOptions = [
  ['Individual prepaid', 'An allowance for one feature.'],
  ['Bundled prepaid', 'A package covering multiple features.'],
  ['Pay per use', 'A price for each use.'],
  ['Free trial quota', 'A limited trial allowance.'],
] as const

export type AssistantPlansProps = { onAuthorize?: () => void }

/** No caller-supplied offers, checkout links or allowances can confer access. */
export function AssistantPlansView({ state, authLoading = false, onCheck, onAuthorize }: {
  state: BillingReadState
  authLoading?: boolean
  onCheck: () => void
  onAuthorize?: () => void
}) {
  return <details className="assistant-plans">
    <summary>Plans and usage</summary>
    <div className="assistant-plans-content">
      <p>Commercial pricing is not published. Ask and Bots remain available with their current limits.</p>
      <dl className="assistant-plans-options">
        {planOptions.map(([label, description]) => <div key={label}>
          <dt>{label}</dt><dd>{description}</dd>
        </div>)}
      </dl>
      <div className="assistant-plans-status" role="status" aria-live="polite">
        {authLoading ? 'Account loading.' : !state.owner
          ? 'No sign-in is needed to view these options.'
          : state.phase === 'loading' ? 'Checking account status…'
          : state.phase === 'ready' ? 'No commercial plans or paid allowances are configured.'
          : state.phase === 'authorize' ? 'Account authorization is needed to read status. This does not activate a paid plan.'
          : state.phase === 'error' ? 'Account status is unavailable. You can retry; Ask and Bots are unchanged.'
          : 'You can check the status for your signed-in account.'}
      </div>
      {!authLoading && state.owner && <div className="assistant-plans-actions">
        {state.phase === 'authorize' && onAuthorize
          ? <button type="button" onClick={onAuthorize}>Authorize account status</button>
          : <button type="button" disabled={state.phase === 'loading'} onClick={onCheck}>
            {state.phase === 'error' || state.phase === 'authorize' ? 'Retry account status' : 'Check account status'}
          </button>}
        {state.phase === 'loading' && <button type="button" onClick={onCheck}>Cancel status check</button>}
      </div>}
    </div>
  </details>
}

export default function AssistantPlans({ onAuthorize }: AssistantPlansProps) {
  const { isAuthenticated, isLoading, user, getAccessTokenSilently } = useAuth0()
  const owner = !isLoading && isAuthenticated && user?.sub
    ? JSON.stringify([user.iss ?? '', user.sub]) : null
  const session = useMemo(() => {
    const next = createBillingStatusSession(signal => readPublishedBillingStatus({
      origin: window.PDAO_CONFIG?.walletApi?.origin,
      getToken: options => getAccessTokenSilently(options),
      signal,
    }))
    next.setOwner(owner)
    return next
  }, [owner, getAccessTokenSilently])
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot)
  useEffect(() => () => session.cancel(), [session])
  if (LocalBilling && !isLoading && !isAuthenticated && window.location.origin === 'http://127.0.0.1:5174') {
    return <Suspense fallback={<p role="status">Opening plans…</p>}><LocalBilling /></Suspense>
  }
  return <AssistantPlansView state={state} authLoading={isLoading} onAuthorize={onAuthorize}
    onCheck={() => { if (state.phase === 'loading') session.cancel(); else void session.check() }} />
}
