import { useEffect, useState } from 'react'
import { ArrowRight, Check, RotateCcw, ShieldCheck, Wallet } from 'lucide-react'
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
}: {
  authenticated: boolean
  connectedWalletCount: number
  onNavigate: (section: 'wallet' | 'identity') => void
}) {
  const [preferences, setPreferences] = useState<InterfacePreferences>(() => readInterfacePreferences())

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

        <section className="settings-card card-surface settings-data-card">
          <div className="settings-card-heading">
            <span className="settings-card-icon"><ShieldCheck size={18} aria-hidden="true" /></span>
            <div><h2>Sign-in and data</h2><p>{authenticated
              ? 'You are signed in to your PDAO account.'
              : 'Public browsing is available without sign-in; market quotes and account tools require it.'}</p></div>
          </div>
          <div className="settings-security-note">
            <ShieldCheck size={17} aria-hidden="true" />
            <p>Provider credentials stay server-side. Your wallet remains in control of transaction signing.</p>
          </div>
          <button type="button" className="settings-link" onClick={() => onNavigate('identity')}>
            Identity and privacy <ArrowRight size={15} aria-hidden="true" />
          </button>
        </section>
      </div>
    </section>
  )
}
