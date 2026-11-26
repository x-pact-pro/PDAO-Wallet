import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, X } from 'lucide-react'
import { checkRecoveryPhrase, createRecoveryPhrase } from './lib/mnemonic'
import type { WalletRecord } from './lib/walletVault'

export type VaultAction = { mode: 'create' | 'import'; launcher: HTMLButtonElement } |
  { mode: 'unlock'; launcher: HTMLButtonElement; record: WalletRecord }

export function LocalWalletDialog({ action, onClose, onSaved, onUnlocked }: {
  action: VaultAction
  onClose: () => void
  onSaved: (record: WalletRecord) => void
  onUnlocked?: (record: WalletRecord) => void
}) {
  const { mode: flow, launcher } = action
  const [phrase, setPhrase] = useState(() => flow === 'create' ? createRecoveryPhrase() : '')
  const [passphrase, setPassphrase] = useState('')
  const [backupConfirmed, setBackupConfirmed] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const vaultDialog = useRef<HTMLDialogElement>(null)
  const dialogTitle = useRef<HTMLHeadingElement>(null)
  const submitting = useRef(false)
  const backdropPress = useRef(false)
  useLayoutEffect(() => {
    const dialog = vaultDialog.current
    if (!dialog) return
    dialog.showModal()
    dialogTitle.current?.focus({ preventScroll: true })
    return () => {
      dialog.close()
      if (launcher.isConnected) launcher.focus({ preventScroll: true })
    }
  }, [launcher])

  function closeFlow() { if (!submitting.current) onClose() }

  function handleDialogKey(event: React.KeyboardEvent<HTMLDialogElement>) {
    // Keep app-level shortcuts from acting on the inert page behind the dialog.
    event.stopPropagation()
    if (event.key !== 'Tab') return
    const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled, textarea:enabled')
    const first = controls[0]
    const last = controls[controls.length - 1]
    const active = document.activeElement
    if (!first || (event.shiftKey ? active === first || active === dialogTitle.current : active === last)) {
      event.preventDefault()
      const target = (event.shiftKey ? last : first) ?? dialogTitle.current
      target?.focus()
    }
  }

  function outsideDialog(event: React.PointerEvent<HTMLDialogElement> | React.MouseEvent<HTMLDialogElement>) {
    if (event.target !== event.currentTarget) return false
    const { left, top, right, bottom } = event.currentTarget.getBoundingClientRect()
    return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom
  }

  const canSubmit = flow === 'unlock' ? Boolean(passphrase) : passphrase.length >= 12 &&
    (flow === 'create' ? backupConfirmed : checkRecoveryPhrase(phrase))

  async function submitWallet(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (submitting.current || !canSubmit) return
    submitting.current = true
    setBusy(true)
    setError('')
    dialogTitle.current?.focus({ preventScroll: true })
    try {
      const { saveWallet, unlockWallet } = await import('./lib/walletVault')
      if (action.mode === 'unlock') {
        await unlockWallet(action.record, passphrase)
        onUnlocked?.(action.record)
      } else {
        const record = await saveWallet(phrase, passphrase)
        onSaved(record)
      }
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not open the local wallet.')
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return createPortal(
    <dialog ref={vaultDialog} className="wallet-modal card-surface" aria-labelledby="wallet-modal-title"
      aria-busy={busy} onKeyDown={handleDialogKey}
      onCancel={event => { event.preventDefault(); if (!submitting.current) closeFlow() }}
      onPointerDown={event => { backdropPress.current = event.button === 0 && outsideDialog(event) }}
      onClick={event => {
        if (backdropPress.current && !submitting.current && outsideDialog(event)) closeFlow()
        backdropPress.current = false
      }}>
      <form onSubmit={submitWallet}>
        <fieldset disabled={busy}>
          <div className="modal-heading"><div>
            <span className="small-label">LOCAL WALLET VAULT</span>
            <h2 id="wallet-modal-title" ref={dialogTitle} tabIndex={-1}>
              {flow === 'create' ? 'Create your wallet' : flow === 'import' ? 'Restore your wallet' : 'Unlock your wallet'}
            </h2>
          </div><button type="button" className="icon-button" aria-label="Close" onClick={closeFlow}><X size={18} /></button></div>
          {flow === 'create' && <>
            <p className="modal-copy">Write these words down and keep them offline. This is the only recovery key to your wallet.</p>
            <div className="phrase-grid">{phrase.split(' ').map((word, index) => <div key={`${word}-${index}`}>
              <small>{String(index + 1).padStart(2, '0')}</small><b>{word}</b>
            </div>)}</div>
            <button type="button" className="phrase-copy" onClick={() => void navigator.clipboard.writeText(phrase)
              .then(() => setCopied(true))
              .catch(() => setError('Clipboard access failed. Write the words down manually.'))}>
              {copied ? 'Recovery phrase copied' : 'Copy recovery phrase'} <ArrowUpRight size={14} />
            </button>
            <label className="backup-confirm"><input type="checkbox" checked={backupConfirmed} onChange={event => setBackupConfirmed(event.target.checked)} />
              <span>I’ve written the recovery phrase down and stored it offline.</span>
            </label>
          </>}
          {flow === 'import' && <>
            <label className="modal-field">Recovery phrase<textarea value={phrase} onChange={event => setPhrase(event.target.value)}
              placeholder="Enter your 12 or 24 recovery words" rows={3} autoComplete="off" spellCheck={false} /></label>
            <p className={`phrase-validity ${phrase.trim() ? checkRecoveryPhrase(phrase) ? 'valid' : 'invalid' : ''}`}>
              {phrase.trim() ? checkRecoveryPhrase(phrase) ? 'Recovery phrase verified' : 'Check the words and their order' : 'Phrase is processed on this device only'}
            </p>
          </>}
          <label className="modal-field">Unlock passphrase<input type="password" value={passphrase}
            onChange={event => setPassphrase(event.target.value)} minLength={flow === 'unlock' ? undefined : 12}
            autoComplete={flow === 'unlock' ? 'current-password' : 'new-password'}
            placeholder={flow === 'unlock' ? 'Your wallet passphrase' : 'At least 12 characters'} /></label>
          {flow !== 'unlock' && <p className="passphrase-hint">This passphrase encrypts the wallet on this device. It cannot recover a lost recovery phrase.</p>}
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="button-secondary" onClick={closeFlow}>Cancel</button>
            <button type="submit" className="button-primary" disabled={!canSubmit}>
              {flow === 'unlock' ? busy ? 'Unlocking…' : 'Unlock wallet' : busy ? 'Encrypting…' : flow === 'create' ? 'Encrypt & save wallet' : 'Restore & encrypt'}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>, document.body)
}

export function LocalWalletSetup({ onSaved, onConnect, compact = false }: {
  onSaved: (record: WalletRecord) => void
  onConnect?: () => void
  compact?: boolean
}) {
  const [action, setAction] = useState<VaultAction | null>(null)
  const controls = <div className="local-wallet-setup">
    <button type="button" className="button-primary" onClick={e => setAction({ mode: 'create', launcher: e.currentTarget })}>Create a PDAO wallet</button>
    <button type="button" className="button-secondary" onClick={e => setAction({ mode: 'import', launcher: e.currentTarget })}>Restore a PDAO wallet</button>
    {onConnect && <button type="button" className="button-secondary" onClick={onConnect}>Connect another wallet</button>}
    {action && <LocalWalletDialog action={action} onSaved={onSaved} onClose={() => setAction(null)} />}
  </div>
  return compact ? <details className="swap-settings"><summary>Use a PDAO wallet</summary>{controls}</details> : controls
}

export default LocalWalletSetup
