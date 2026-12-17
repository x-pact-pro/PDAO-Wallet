import { useEffect, useState } from 'react'
import {
  ArrowRight, Check, FileText, Fingerprint, Gauge, LifeBuoy, LockKeyhole, UserRoundX,
  Monitor, RotateCcw, ShieldCheck, SlidersHorizontal, Sparkles, Wallet,
} from 'lucide-react'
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
  onAccountAction,
}: {
  authenticated: boolean
  connectedWalletCount: number
  onNavigate: (section: 'wallet' | 'identity') => void
  onAccountAction: () => void
}) {
  const [preferences, setPreferences] = useState<InterfacePreferences>(() => readInterfacePreferences())
  const [vaultLocked, setVaultLocked] = useState(false)

  useEffect(() => {
    applyInterfacePreferences(preferences)
    try {
      saveInterfacePreferences(preferences)
    } catch {
      // Keep the selected preferences for this session if browser storage is unavailable.
    }
  }, [preferences])

  const setDensity = (density: InterfaceDensity) => setPreferences(current => ({ ...current, density }))
  const reset = () => setPreferences({ ...DEFAULT_INTERFACE_PREFERENCES })
  const lockWallets = async () => {
    const { lockWalletSession } = await import('./lib/walletVault')
    lockWalletSession()
    setVaultLocked(true)
  }

  return (
    <section className="settings-page" aria-label="PDAO Wallet settings">
      <header className="settings-hero">
        <div className="settings-hero-copy">
          <span className="settings-kicker"><SlidersHorizontal size={13} /> WALLET SETTINGS</span>
          <h2>Your wallet, your choices.</h2>
          <p>Set your display preferences, protect wallets on this device, and manage your account and connections.</p>
          <div className="settings-status-row" aria-label="Wallet status">
            <span><i className="settings-status-dot" /> {authenticated ? 'Account signed in' : 'Wallet available without sign-in'}</span>
            <span><i className="settings-status-dot" /> {connectedWalletCount ? `${connectedWalletCount} connected wallet${connectedWalletCount === 1 ? '' : 's'}` : 'No connected wallets'}</span>
          </div>
        </div>
        <div className="settings-hero-visual" aria-hidden="true">
          <div className="settings-orbit settings-orbit-a" />
          <div className="settings-orbit settings-orbit-b" />
          <div className="settings-glass-core">
            <img src={`${import.meta.env.BASE_URL}assets/pdao-mark.png`} width="54" height="54" alt="" />
            <b>PDAO</b>
            <small>WALLET SYSTEM</small>
          </div>
          <span className="settings-orbit-point point-a" />
          <span className="settings-orbit-point point-b" />
        </div>
      </header>

      <div className="settings-section-heading">
        <div><span className="settings-kicker">PREFERENCES &amp; SECURITY</span><h3>Settings</h3></div>
        <button type="button" className="settings-reset" onClick={reset}>
          <RotateCcw size={14} aria-hidden="true" /> Reset appearance
        </button>
      </div>

      <div className="settings-grid">
        <section className="settings-card settings-appearance">
          <div className="settings-card-heading">
            <span className="settings-icon"><Monitor size={18} aria-hidden="true" /></span>
            <div><h3>Appearance</h3><p>Adjust spacing and motion on this device.</p></div>
          </div>
          <fieldset className="settings-density">
            <legend>Interface density</legend>
            {(['comfortable', 'compact'] as const).map(option => (
              <button
                key={option}
                type="button"
                aria-pressed={preferences.density === option}
                className={preferences.density === option ? 'settings-option selected' : 'settings-option'}
                onClick={() => setDensity(option)}
              >
                <span className="settings-option-icon">{option === 'comfortable' ? <Sparkles size={15} /> : <Gauge size={15} />}</span>
                <span className="settings-option-copy"><b>{option === 'comfortable' ? 'Comfortable' : 'Compact'}</b>
                  <small>{option === 'comfortable' ? 'More breathing room between sections' : 'Fit more information on screen'}</small>
                </span>
                {preferences.density === option && <Check size={16} aria-hidden="true" />}
              </button>
            ))}
          </fieldset>
          <label className="settings-toggle">
            <span><b>Reduce animation</b><small>Limit motion and visual effects.</small></span>
            <input
              type="checkbox"
              checked={preferences.reduceMotion}
              onChange={event => setPreferences(current => ({ ...current, reduceMotion: event.target.checked }))}
            />
          </label>
        </section>

        <section className="settings-card">
          <div className="settings-card-heading">
            <span className="settings-icon"><LockKeyhole size={18} aria-hidden="true" /></span>
            <div><h3>Wallet security</h3><p>Your self-custody wallets are encrypted on this device.</p></div>
          </div>
          <div className="settings-security-panel">
            <ShieldCheck size={17} aria-hidden="true" />
            <p>Every transaction needs your approval. Signing in to your PDAO account does not approve wallet activity.</p>
          </div>
          <div className="settings-action-stack">
            <button type="button" className="settings-action" onClick={() => onNavigate('wallet')}>
              <span><b>Manage your wallets</b><small>Import, restore, back up, or remove a wallet.</small></span><ArrowRight size={16} />
            </button>
            <button type="button" className="settings-action" onClick={() => void lockWallets()}>
              <span><b>{vaultLocked ? 'Wallets locked' : 'Lock your wallets'}</b><small>{vaultLocked ? 'Unlock a wallet before signing again.' : 'Lock wallets on this device and unlock again before signing.'}</small></span>
              {vaultLocked ? <Check size={16} /> : <LockKeyhole size={15} />}
            </button>
          </div>
        </section>

        <section className="settings-card">
          <div className="settings-card-heading">
            <span className="settings-icon"><Wallet size={18} aria-hidden="true" /></span>
            <div><h3>Connected wallets</h3><p>{connectedWalletCount
              ? `${connectedWalletCount} wallet connection${connectedWalletCount === 1 ? '' : 's'} active for this session.`
              : 'Connect another wallet to view and use its public account.'}</p></div>
          </div>
          <div className="settings-security-panel">
            <Fingerprint size={17} aria-hidden="true" />
            <p>Connections expose public addresses only. Each wallet controls its own signing requests.</p>
          </div>
          <button type="button" className="settings-primary-action" onClick={() => onNavigate('wallet')}>
            Open wallet connections <ArrowRight size={15} aria-hidden="true" />
          </button>
        </section>

        <section className="settings-card">
          <div className="settings-card-heading">
            <span className="settings-icon"><ShieldCheck size={18} aria-hidden="true" /></span>
            <div><h3>Account and privacy</h3><p>{authenticated
              ? 'You are signed in to your PDAO account.'
              : 'Wallet browsing is available without an account.'}</p></div>
          </div>
          <div className="settings-security-panel">
            <ShieldCheck size={17} aria-hidden="true" />
            <p>Your recovery phrase and private keys stay in your local vault. Your PDAO account and wallet approvals are separate.</p>
          </div>
          <div className="settings-account-actions">
            <button type="button" className="settings-primary-action" onClick={onAccountAction}>
              {authenticated ? 'Sign out of PDAO Wallet' : 'Open sign-in options'} <ArrowRight size={15} aria-hidden="true" />
            </button>
            <button type="button" className="settings-action" onClick={() => onNavigate('identity')}>
              <span><b>Identity and privacy choices</b><small>Review optional sign-in and verification services.</small></span><ArrowRight size={16} />
            </button>
            <a className="settings-action" href="#help?deletion">
              <span><b>Delete your PDAO account</b><small>See what is removed and submit a deletion request.</small></span><UserRoundX size={16} aria-hidden="true" />
            </a>
          </div>
        </section>
      </div>

      <footer className="settings-footer">
        <span><img src={`${import.meta.env.BASE_URL}assets/pdao-mark.png`} width="22" height="22" alt="" /> PDAO Wallet <small>Self-custody, on your terms.</small></span>
        <nav aria-label="Legal and support">
          <a className="settings-legal-link" href="#help?privacy"><ShieldCheck size={14} aria-hidden="true" /> Privacy</a>
          <a className="settings-legal-link" href="#help?terms"><FileText size={14} aria-hidden="true" /> Terms</a>
          <a className="settings-legal-link" href="#help?support"><LifeBuoy size={14} aria-hidden="true" /> Support</a>
        </nav>
      </footer>
    </section>
  )
}
