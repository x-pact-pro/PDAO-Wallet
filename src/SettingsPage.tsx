import { useEffect, useState } from 'react'
import { ArrowRight, Check, RotateCcw, ShieldCheck, Wallet } from 'lucide-react'
import { setPortfolioReadRpc } from './lib/portfolio'
import {
  readRpcEndpoints,
  READ_RPC_NETWORKS,
  verifyReadRpcEndpoint,
  type ReadRpcNetwork,
} from './lib/readRpcSettings'
import {
  applyInterfacePreferences,
  DEFAULT_INTERFACE_PREFERENCES,
  readInterfacePreferences,
  saveInterfacePreferences,
  type InterfaceDensity,
  type InterfacePreferences,
} from './lib/interfacePreferences'
import './SettingsPage.css'

export function SettingsPage({
  authenticated,
  connectedWalletCount,
  onNavigate,
  onRpcChange,
}: {
  authenticated: boolean
  connectedWalletCount: number
  onNavigate: (section: 'wallet' | 'identity') => void
  onRpcChange: () => void
}) {
  const [preferences, setPreferences] = useState<InterfacePreferences>(() => readInterfacePreferences())
  const [rpcNetwork, setRpcNetwork] = useState<ReadRpcNetwork>('solana-mainnet')
  const [rpcEndpoints, setRpcEndpoints] = useState(() => readRpcEndpoints())
  const [rpcEndpoint, setRpcEndpoint] = useState(() => readRpcEndpoints()['solana-mainnet'] ?? '')
  const [rpcStatus, setRpcStatus] = useState<{ kind: 'idle' | 'checking' | 'success' | 'error'; message: string }>({ kind: 'idle', message: '' })
  const [showRpcEndpoint, setShowRpcEndpoint] = useState(false)

  useEffect(() => {
    applyInterfacePreferences(preferences)
    try {
      saveInterfacePreferences(preferences)
    } catch {
      // Preferences remain usable for this session when browser storage is unavailable.
    }
  }, [preferences])

  const setDensity = (density: InterfaceDensity) => {
    setPreferences(current => ({ ...current, density }))
  }

  const changeRpcNetwork = (network: ReadRpcNetwork) => {
    setRpcNetwork(network)
    setRpcEndpoint(rpcEndpoints[network] ?? '')
    setRpcStatus({ kind: 'idle', message: '' })
  }

  const saveRpc = async () => {
    setRpcStatus({ kind: 'checking', message: 'Checking the Mainnet network…' })
    try {
      const verified = await verifyReadRpcEndpoint(rpcNetwork, rpcEndpoint)
      setPortfolioReadRpc(rpcNetwork, verified)
      const next = { ...rpcEndpoints, [rpcNetwork]: verified }
      setRpcEndpoints(next)
      setRpcEndpoint(verified)
      setRpcStatus({ kind: 'success', message: 'Verified for Mainnet. This endpoint is preferred for direct RPC reads; configured indexed APIs remain available.' })
      onRpcChange()
    } catch (error) {
      setRpcStatus({ kind: 'error', message: error instanceof Error ? error.message : 'Could not verify this RPC endpoint.' })
    }
  }

  const clearRpc = () => {
    try {
      setPortfolioReadRpc(rpcNetwork, null)
      const next = { ...rpcEndpoints }
      delete next[rpcNetwork]
      setRpcEndpoints(next)
      setRpcEndpoint('')
      setRpcStatus({ kind: 'success', message: 'Custom endpoint removed. The wallet will use its configured Mainnet readers.' })
      onRpcChange()
    } catch {
      setRpcStatus({ kind: 'error', message: 'Browser session storage is unavailable. The custom endpoint could not be removed.' })
    }
  }

  const reset = () => setPreferences({ ...DEFAULT_INTERFACE_PREFERENCES })

  return (
    <section className="settings-page" aria-label="Wallet settings">
      <div className="settings-intro card-surface">
        <span className="settings-intro-icon"><ShieldCheck size={20} aria-hidden="true" /></span>
        <div>
          <h2>Simple controls, wallet approval stays with you</h2>
          <p>Changes here stay on this device. Every transfer or trade still needs your wallet’s approval.</p>
        </div>
        <button type="button" className="settings-reset" onClick={reset}>
          <RotateCcw size={14} aria-hidden="true" /> Reset appearance
        </button>
      </div>

      <div className="settings-grid">
        <section className="settings-card card-surface">
          <div className="settings-card-heading">
            <span className="settings-card-icon"><span aria-hidden="true">Aa</span></span>
            <div><h2>Appearance</h2><p>Choose a comfortable layout for this screen.</p></div>
          </div>
          <fieldset className="settings-density">
            <legend>Interface spacing</legend>
            {(['comfortable', 'compact'] as const).map(option => (
              <button
                key={option}
                type="button"
                aria-pressed={preferences.density === option}
                className={preferences.density === option ? 'settings-option selected' : 'settings-option'}
                onClick={() => setDensity(option)}
              >
                <span><b>{option === 'comfortable' ? 'Comfortable' : 'Compact'}</b>
                  <small>{option === 'comfortable' ? 'More room between sections' : 'Fit more on the screen'}</small>
                </span>
                {preferences.density === option && <Check size={16} aria-hidden="true" />}
              </button>
            ))}
          </fieldset>
          <label className="settings-toggle">
            <span><b>Reduce animation</b><small>Use shorter transitions and fewer moving effects.</small></span>
            <input
              type="checkbox"
              checked={preferences.reduceMotion}
              onChange={event => setPreferences(current => ({ ...current, reduceMotion: event.target.checked }))}
            />
          </label>
        </section>

        <section className="settings-card card-surface">
          <div className="settings-card-heading">
            <span className="settings-card-icon"><Wallet size={18} aria-hidden="true" /></span>
            <div><h2>Wallet connections</h2><p>{connectedWalletCount
              ? `${connectedWalletCount} wallet connection${connectedWalletCount === 1 ? '' : 's'} active in this session.`
              : 'No external wallet is connected in this session.'}</p></div>
          </div>
          <div className="settings-security-note">
            <ShieldCheck size={17} aria-hidden="true" />
            <p>Connecting a wallet does not approve a trade. Review and sign each transaction in your wallet.</p>
          </div>
          <button type="button" className="settings-link" onClick={() => onNavigate('wallet')}>
            Manage wallets <ArrowRight size={15} aria-hidden="true" />
          </button>
        </section>

        <section className="settings-card card-surface settings-rpc-card">
          <div className="settings-card-heading">
            <span className="settings-card-icon"><span aria-hidden="true">RPC</span></span>
            <div><h2>Read-only network source</h2><p>Use your own public Mainnet RPC for portfolio balances and token discovery.</p></div>
          </div>
          <form className="settings-rpc-form" onSubmit={event => { event.preventDefault(); void saveRpc() }}>
            <label className="settings-rpc-field">
              <span>Network</span>
              <select id="read-rpc-network" name="readRpcNetwork" value={rpcNetwork} disabled={rpcStatus.kind === 'checking'} onChange={event => changeRpcNetwork(event.target.value as ReadRpcNetwork)}>
                {READ_RPC_NETWORKS.map(network => <option key={network.id} value={network.id}>{network.label} Mainnet</option>)}
              </select>
            </label>
            <label className="settings-rpc-field">
              <span>HTTPS RPC endpoint</span>
              <div className="settings-rpc-input-row">
                <input
                  id="read-rpc-endpoint"
                  name="readRpcEndpoint"
                  type={showRpcEndpoint ? 'text' : 'password'}
                  value={rpcEndpoint}
                  disabled={rpcStatus.kind === 'checking'}
                  onChange={event => { setRpcEndpoint(event.target.value); setRpcStatus({ kind: 'idle', message: '' }) }}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="https://your-read-only-mainnet-rpc"
                  aria-label="Read-only Mainnet RPC endpoint"
                />
                <button type="button" className="settings-rpc-reveal" disabled={rpcStatus.kind === 'checking'} onClick={() => setShowRpcEndpoint(current => !current)}>
                  {showRpcEndpoint ? 'Hide' : 'Show'}
                </button>
              </div>
            </label>
            <p className="settings-rpc-disclosure">
              The endpoint is kept in this tab’s session storage and is used only for portfolio reads. The RPC provider can see wallet addresses and requests. If the URL contains a provider key, that key is sent to the provider and is accessible to scripts running in this page. Use a restricted read-only key. This setting never changes transaction signing or broadcast endpoints.
            </p>
            <div className="settings-rpc-actions">
              <button type="submit" className="settings-link" disabled={!rpcEndpoint.trim() || rpcStatus.kind === 'checking'}>
                {rpcStatus.kind === 'checking' ? 'Checking…' : 'Verify and use'}
                <ArrowRight size={15} aria-hidden="true" />
              </button>
              {rpcEndpoints[rpcNetwork] && <button type="button" className="settings-rpc-remove" disabled={rpcStatus.kind === 'checking'} onClick={clearRpc}>Remove custom RPC</button>}
            </div>
          </form>
          {rpcStatus.message && <p className={`settings-rpc-status ${rpcStatus.kind}`} role="status">{rpcStatus.message}</p>}
        </section>

        <section className="settings-card card-surface settings-data-card">
          <div className="settings-card-heading">
            <span className="settings-card-icon"><ShieldCheck size={18} aria-hidden="true" /></span>
            <div><h2>Sign-in and data</h2><p>{authenticated
              ? 'You are signed in to your PDAO account.'
              : 'Wallet features remain available without an account sign-in.'}</p></div>
          </div>
          <div className="settings-security-note">
            <ShieldCheck size={17} aria-hidden="true" />
            <p>Service credentials stay server-side. Optional read-only RPC URLs are kept in this tab’s session; never enter wallet signing keys here.</p>
          </div>
          <button type="button" className="settings-link" onClick={() => onNavigate('identity')}>
            Identity and privacy <ArrowRight size={15} aria-hidden="true" />
          </button>
        </section>
      </div>
    </section>
  )
}
