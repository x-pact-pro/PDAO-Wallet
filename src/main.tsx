import { lazy, StrictMode, Suspense, useState } from 'react'
import { createRoot } from 'react-dom/client'
import Welcome from './Welcome'
import './design-system.css'
import './welcome.css'

const loadWallet = () => import('./AppShell')
const WalletApp = lazy(loadWallet)

function EntryPoint() {
  const [entered, setEntered] = useState(() => new URLSearchParams(window.location.search).has('code'))
  if (entered) {
    return <Suspense fallback={<div className="wallet-loading" role="status">Opening your wallet…</div>}><WalletApp /></Suspense>
  }
  return <Welcome onEnter={() => setEntered(true)} onWarmup={() => { void loadWallet() }} />
}

createRoot(document.getElementById('root')!).render(
  <StrictMode><EntryPoint /></StrictMode>
)
