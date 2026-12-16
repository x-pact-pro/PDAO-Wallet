import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, X } from 'lucide-react'
import {
  checkRecoveryPhrase,
  createRecoveryPhrase,
  getRecoveryPhraseLanguage,
  RECOVERY_PHRASE_LANGUAGES,
  type RecoveryPhraseLanguage,
  type RecoveryPhraseWordCount,
} from './lib/mnemonic'
import { createRecoveryPhraseConfirmationPositions, isRecoveryPhraseBackupConfirmed, verifyRecoveryPhraseConfirmation } from './lib/recoveryPhraseConfirmation'
import type { WalletRecord } from './lib/walletVault'

export type VaultAction = { mode: 'create' | 'import'; launcher: HTMLButtonElement } |
  { mode: 'unlock'; launcher: HTMLButtonElement; record: WalletRecord } |
  { mode: 'import-key'; launcher: HTMLButtonElement } |
  { mode: 'export-key'; launcher: HTMLButtonElement; record: WalletRecord; chain: 'solana' | 'evm' } |
  { mode: 'export-phrase'; launcher: HTMLButtonElement; record: WalletRecord }

export function SecretRevealStatus({ kind }: { kind: 'private-key' | 'recovery-phrase' }) {
  const label = kind === 'private-key' ? 'Private key' : 'Recovery phrase'
  return <p className="sr-only" role="status">{label} revealed for up to 30 seconds.</p>
}

export function SensitiveSecretRegion({ children }: { children: React.ReactNode }) {
  return <div className="exported-key" aria-live="off">{children}</div>
}

export function LocalWalletDialog({ action, onClose, onSaved, onUnlocked }: {
  action: VaultAction
  onClose: () => void
  onSaved: (record: WalletRecord) => void
  onUnlocked?: (record: WalletRecord) => void
}) {
  const { mode: flow, launcher } = action
  const [phraseLanguage, setPhraseLanguage] = useState<RecoveryPhraseLanguage>('english')
  const [phraseWordCount, setPhraseWordCount] = useState<RecoveryPhraseWordCount>(12)
  const [phrase, setPhrase] = useState(() => flow === 'create' ? createRecoveryPhrase(12, 'english') : '')
  const [confirmationPositions, setConfirmationPositions] = useState(() =>
    flow === 'create' ? createRecoveryPhraseConfirmationPositions(phrase.trim().split(/\s+/u).length) : [])
  const [confirmationAnswers, setConfirmationAnswers] = useState<string[]>(['', '', ''])
  const [mnemonicPassphrase, setMnemonicPassphrase] = useState('')
  const [mnemonicPassphraseConfirmation, setMnemonicPassphraseConfirmation] = useState('')
  const [backupCheckStarted, setBackupCheckStarted] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  const [privateKeyInput, setPrivateKeyInput] = useState('')
  const [keystorePassword, setKeystorePassword] = useState('')
  const [keyChain, setKeyChain] = useState<'solana' | 'evm'>('solana')
  const [keyExportFormat, setKeyExportFormat] = useState<'native' | 'json'>('native')
  const [exportKeystorePassword, setExportKeystorePassword] = useState('')
  const [exportKeystorePasswordConfirmation, setExportKeystorePasswordConfirmation] = useState('')
  const [exportedKey, setExportedKey] = useState('')
  const [exportedPhrase, setExportedPhrase] = useState('')
  const [exportedMnemonicPassphrase, setExportedMnemonicPassphrase] = useState('')
  const [exportConfirmed, setExportConfirmed] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const vaultDialog = useRef<HTMLDialogElement>(null)
  const dialogTitle = useRef<HTMLHeadingElement>(null)
  const submitting = useRef(false)
  const backdropPress = useRef(false)
  const clearExportTimer = useRef<number | undefined>(undefined)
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
  useEffect(() => () => {
    if (clearExportTimer.current !== undefined) window.clearTimeout(clearExportTimer.current)
  }, [])

  function clearSensitiveState() {
    setPhrase('')
    setMnemonicPassphrase('')
    setMnemonicPassphraseConfirmation('')
    setBackupCheckStarted(false)
    setPassphrase('')
    setPrivateKeyInput('')
    setKeystorePassword('')
    setExportKeystorePassword('')
    setExportKeystorePasswordConfirmation('')
    setExportedKey('')
    setExportedPhrase('')
    setExportedMnemonicPassphrase('')
    setConfirmationAnswers(['', '', ''])
  }

  function closeFlow() {
    if (submitting.current) return
    clearSensitiveState()
    onClose()
  }

  function handleDialogKey(event: React.KeyboardEvent<HTMLDialogElement>) {
    // Keep app-level shortcuts from acting on the inert page behind the dialog.
    event.stopPropagation()
    if (event.key !== 'Tab') return
    const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled, textarea:enabled, select:enabled')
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

  const importingEvmKeystore = flow === 'import-key' && keyChain === 'evm' && privateKeyInput.trimStart().startsWith('{')
  const exportingEncryptedKeystore = flow === 'export-key' && action.mode === 'export-key' && action.chain === 'evm' && keyExportFormat === 'json'
  const backupWordsConfirmed = verifyRecoveryPhraseConfirmation(phrase, confirmationPositions, confirmationAnswers)
  const backupConfirmed = flow === 'create' && isRecoveryPhraseBackupConfirmed({
    challengeStarted: backupCheckStarted,
    phrase,
    positions: confirmationPositions,
    answers: confirmationAnswers,
    bip39Passphrase: mnemonicPassphrase,
    bip39PassphraseConfirmation: mnemonicPassphraseConfirmation,
  })
  const canSubmit = flow === 'unlock' ? Boolean(passphrase)
    : flow === 'export-key' || flow === 'export-phrase' ? Boolean(passphrase) && exportConfirmed &&
      (!exportingEncryptedKeystore || (exportKeystorePassword.length >= 12 &&
        exportKeystorePassword === exportKeystorePasswordConfirmation))
      : passphrase.length >= 12 &&
        (flow === 'create' ? backupConfirmed
          : flow === 'import' ? checkRecoveryPhrase(phrase)
            : Boolean(privateKeyInput.trim()) && (!importingEvmKeystore || Boolean(keystorePassword)))

  async function submitWallet(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (submitting.current || !canSubmit) return
    submitting.current = true
    setBusy(true)
    setError('')
    dialogTitle.current?.focus({ preventScroll: true })
    try {
      const { exportWalletPrivateKey, exportWalletRecoveryPhrase, saveWallet, saveWalletPrivateKey, unlockWallet } = await import('./lib/walletVault')
      if (action.mode === 'unlock') {
        await unlockWallet(action.record, passphrase)
        onUnlocked?.(action.record)
      } else if (action.mode === 'export-key') {
        const value = await exportWalletPrivateKey(action.record, passphrase, action.chain, keyExportFormat,
          exportingEncryptedKeystore ? exportKeystorePassword : undefined)
        setExportedKey(value)
        setPassphrase('')
        setExportKeystorePassword('')
        setExportKeystorePasswordConfirmation('')
        setExportConfirmed(false)
        setCopied(false)
        if (clearExportTimer.current !== undefined) window.clearTimeout(clearExportTimer.current)
        clearExportTimer.current = window.setTimeout(() => setExportedKey(''), 30_000)
        return
      } else if (action.mode === 'export-phrase') {
        const value = await exportWalletRecoveryPhrase(action.record, passphrase)
        setExportedPhrase(value.phrase)
        setExportedMnemonicPassphrase(value.mnemonicPassphrase)
        setPassphrase('')
        setExportConfirmed(false)
        setCopied(false)
        if (clearExportTimer.current !== undefined) window.clearTimeout(clearExportTimer.current)
        clearExportTimer.current = window.setTimeout(() => {
          setExportedPhrase('')
          setExportedMnemonicPassphrase('')
        }, 30_000)
        return
      } else if (action.mode === 'import-key') {
        const record = await saveWalletPrivateKey(keyChain, privateKeyInput, passphrase, keystorePassword)
        clearSensitiveState()
        onSaved(record)
      } else {
        const record = await saveWallet(phrase, passphrase, mnemonicPassphrase)
        clearSensitiveState()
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
              {flow === 'create' ? 'Create your wallet' : flow === 'import' ? 'Restore with recovery phrase'
                : flow === 'import-key' ? 'Import a private key' : flow === 'export-key' ? `Export ${action.chain === 'solana' ? 'Solana' : 'EVM'} private key`
                  : flow === 'export-phrase' ? 'Export recovery phrase'
                  : 'Unlock your wallet'}
            </h2>
          </div><button type="button" className="icon-button" aria-label="Close" onClick={closeFlow}><X size={18} /></button></div>
          {flow === 'create' && <>
            <p className="modal-copy">Write these words down and keep them offline. This is the only recovery key to your wallet.</p>
            <div className="wallet-recovery-options">
              <label className="modal-field">Phrase language<select value={phraseLanguage} onChange={event => {
                const language = event.target.value as RecoveryPhraseLanguage
                const nextPhrase = createRecoveryPhrase(phraseWordCount, language)
                setPhraseLanguage(language)
                setPhrase(nextPhrase)
                setConfirmationPositions(createRecoveryPhraseConfirmationPositions(nextPhrase.trim().split(/\s+/u).length))
                setConfirmationAnswers(['', '', ''])
                setBackupCheckStarted(false)
                setCopied(false)
              }}>
                {RECOVERY_PHRASE_LANGUAGES.map(language => <option key={language.id} value={language.id}>{language.label}</option>)}
              </select></label>
              <label className="modal-field">Word count<select value={phraseWordCount} onChange={event => {
                const count = Number(event.target.value) as RecoveryPhraseWordCount
                const nextPhrase = createRecoveryPhrase(count, phraseLanguage)
                setPhraseWordCount(count)
                setPhrase(nextPhrase)
                setConfirmationPositions(createRecoveryPhraseConfirmationPositions(nextPhrase.trim().split(/\s+/u).length))
                setConfirmationAnswers(['', '', ''])
                setBackupCheckStarted(false)
                setCopied(false)
              }}>
                {[12, 15, 18, 21, 24].map(count => <option key={count} value={count}>{count} words</option>)}
              </select></label>
            </div>
            {!backupCheckStarted && <>
              <div className="phrase-grid">{phrase.normalize('NFKD').trim().split(/\s+/u).map((word, index) => <div key={`${word}-${index}`}>
                <small>{String(index + 1).padStart(2, '0')}</small><b>{word}</b>
              </div>)}</div>
              <button type="button" className="phrase-copy" onClick={() => void navigator.clipboard.writeText(phrase)
                .then(() => setCopied(true))
                .catch(() => setError('Clipboard access failed. Write the words down manually.'))}>
                {copied ? 'Recovery phrase copied' : 'Copy recovery phrase'} <ArrowUpRight size={14} />
              </button>
            </>}
            <label className="modal-field">BIP39 passphrase (optional)<input type="password" autoComplete="off" spellCheck={false}
              value={mnemonicPassphrase} onChange={event => {
                setMnemonicPassphrase(event.target.value)
                setMnemonicPassphraseConfirmation('')
                setBackupCheckStarted(false)
                setConfirmationAnswers(['', '', ''])
              }}
              placeholder="Extra phrase used by some wallets" /></label>
            {mnemonicPassphrase && <label className="modal-field">Confirm BIP39 passphrase<input type="password" autoComplete="off" spellCheck={false}
              aria-invalid={Boolean(mnemonicPassphraseConfirmation && mnemonicPassphrase !== mnemonicPassphraseConfirmation)}
              value={mnemonicPassphraseConfirmation} onChange={event => setMnemonicPassphraseConfirmation(event.target.value)}
              placeholder="Enter the same extra phrase again" />
              {mnemonicPassphrase !== mnemonicPassphraseConfirmation && <span className="phrase-validity invalid" role="status">Enter the same BIP39 passphrase to continue.</span>}
            </label>}
            <p className="passphrase-hint">This is separate from the vault passphrase. If you set it, keep it with your recovery words to restore the same addresses.</p>
            {!backupCheckStarted
              ? <button type="button" className="button-secondary phrase-check-start"
                  disabled={Boolean(mnemonicPassphrase) && mnemonicPassphrase !== mnemonicPassphraseConfirmation}
                  onClick={() => { setBackupCheckStarted(true); setConfirmationAnswers(['', '', '']) }}>
                  Hide phrase and verify backup
                </button>
              : <fieldset className="phrase-confirmation" aria-describedby="phrase-confirmation-help">
                <legend>Verify your backup</legend>
                <p id="phrase-confirmation-help">Using your offline backup, enter the three requested words. The recovery phrase stays hidden during this check.</p>
                {confirmationPositions.map((position, index) => <label className="modal-field" key={position}>
                  Word {position + 1}
                  <input type="text" autoComplete="off" autoCapitalize="none" spellCheck={false}
                    aria-label={`Recovery word ${position + 1}`}
                    value={confirmationAnswers[index] ?? ''}
                    onChange={event => setConfirmationAnswers(current => current.map((answer, answerIndex) =>
                      answerIndex === index ? event.target.value : answer))} />
                </label>)}
                <p className={`phrase-validity ${backupConfirmed ? 'valid' : mnemonicPassphrase && mnemonicPassphrase !== mnemonicPassphraseConfirmation || confirmationAnswers.some(Boolean) ? 'invalid' : ''}`} aria-live="polite">
                  {backupConfirmed ? 'Backup confirmed.' : mnemonicPassphrase && mnemonicPassphrase !== mnemonicPassphraseConfirmation
                    ? 'BIP39 passphrases do not match.'
                    : confirmationAnswers.some(Boolean) && !backupWordsConfirmed ? 'Those words do not match yet.'
                      : 'Your wallet cannot be saved until all three words match.'}
                </p>
                <button type="button" className="phrase-copy" onClick={() => {
                  setBackupCheckStarted(false)
                  setConfirmationAnswers(['', '', ''])
                }}>Show recovery phrase again</button>
              </fieldset>}
          </>}
          {flow === 'import' && <>
            <label className="modal-field">Recovery phrase<input type="password" value={phrase} onChange={event => setPhrase(event.target.value)}
              placeholder="Enter your BIP39 recovery words" autoComplete="off" spellCheck={false} /></label>
            <p className={`phrase-validity ${phrase.trim() ? checkRecoveryPhrase(phrase) ? 'valid' : 'invalid' : ''}`}>
              {phrase.trim() ? checkRecoveryPhrase(phrase)
                ? `${phrase.trim().split(/\s+/u).length} words · ${RECOVERY_PHRASE_LANGUAGES.find(language => language.id === getRecoveryPhraseLanguage(phrase))?.label} BIP39 phrase verified`
                : 'Check the supported language, words, order, and checksum'
                : 'Supports 12, 15, 18, 21, or 24 words in the listed languages. Processed on this device only.'}
            </p>
            <label className="modal-field">BIP39 passphrase (optional)<input type="password" autoComplete="off" spellCheck={false}
              value={mnemonicPassphrase} onChange={event => setMnemonicPassphrase(event.target.value)}
              placeholder="Enter it if your wallet used one" /></label>
            <p className="passphrase-hint">A wrong or missing BIP39 passphrase creates different addresses, even when the recovery words are correct.</p>
          </>}
          {flow === 'import-key' && <>
            <p className="modal-copy">The private key is encrypted on this device. It is never sent to PDAO or a provider. Import only a key you control.</p>
            <label className="modal-field">Network<select value={keyChain} onChange={event => setKeyChain(event.target.value as 'solana' | 'evm')}>
              <option value="solana">Solana</option><option value="evm">Ethereum and EVM networks</option>
            </select></label>
            <label className="modal-field">{keyChain === 'solana' ? 'Solana private key' : 'EVM private key or keystore JSON'}<input type="password" autoComplete="off" spellCheck={false}
              value={privateKeyInput} onChange={event => setPrivateKeyInput(event.target.value)}
              placeholder={keyChain === 'solana' ? 'Base58 secret key or JSON byte array' : '0x-prefixed private key or encrypted keystore JSON'} /></label>
            {importingEvmKeystore && <label className="modal-field">Keystore password<input type="password" autoComplete="off" spellCheck={false}
              value={keystorePassword} onChange={event => setKeystorePassword(event.target.value)} placeholder="Password used to encrypt this EVM keystore" /></label>}
          </>}
          {flow === 'export-key' && <>
            <p className="modal-copy">Export only on a trusted device. Raw keys give full wallet control; encrypted EVM keystores also require their export password.</p>
            {!exportedKey && <label className="modal-field">Export format<select value={keyExportFormat} onChange={event => {
              setKeyExportFormat(event.target.value as 'native' | 'json')
              setExportKeystorePassword('')
              setExportKeystorePasswordConfirmation('')
            }}>
              {action.chain === 'solana'
                ? <><option value="native">Base58 private key</option><option value="json">JSON byte array</option></>
                : <><option value="native">Raw private key</option><option value="json">Encrypted EVM keystore JSON</option></>}
            </select></label>}
            {exportingEncryptedKeystore && !exportedKey && <>
              <label className="modal-field">Export password<input type="password" autoComplete="new-password" spellCheck={false}
                value={exportKeystorePassword} onChange={event => setExportKeystorePassword(event.target.value)} placeholder="At least 12 characters" /></label>
              <label className="modal-field">Confirm export password<input type="password" autoComplete="new-password" spellCheck={false}
                value={exportKeystorePasswordConfirmation} onChange={event => setExportKeystorePasswordConfirmation(event.target.value)} placeholder="Repeat the export password" /></label>
            </>}
            {!exportedKey && <label className="backup-confirm"><input type="checkbox" checked={exportConfirmed}
              onChange={event => setExportConfirmed(event.target.checked)} />
              <span>I understand this export contains private wallet material.</span>
            </label>}
            {exportedKey && <>
              <SecretRevealStatus kind="private-key" />
              <SensitiveSecretRegion>
              <label className="modal-field">{keyExportFormat === 'json' ? action.chain === 'solana' ? 'Solana JSON byte array' : 'Encrypted EVM keystore JSON' : 'Private key'}<textarea readOnly value={exportedKey} rows={5} spellCheck={false} /></label>
              <button type="button" className="phrase-copy" onClick={() => void navigator.clipboard.writeText(exportedKey)
                .then(() => setCopied(true)).catch(() => setError('Clipboard access failed. Select and copy the key manually.'))}>
                {copied ? 'Export copied' : 'Copy export'} <ArrowUpRight size={14} />
              </button>
              <p className="passphrase-hint">This export is hidden automatically after 30 seconds or when you close this dialog. Keep any EVM keystore export password separately.</p>
              </SensitiveSecretRegion>
            </>}
          </>}
          {flow === 'export-phrase' && <>
            <p className="modal-copy">Anyone who sees these words can recover and control this wallet. Reveal them only on a trusted device, and keep the backup offline.</p>
            {!exportedPhrase && <label className="backup-confirm"><input type="checkbox" checked={exportConfirmed}
              onChange={event => setExportConfirmed(event.target.checked)} />
              <span>I understand this recovery phrase gives full control of the wallet.</span>
            </label>}
            {exportedPhrase && <>
              <SecretRevealStatus kind="recovery-phrase" />
              <SensitiveSecretRegion>
              <label className="modal-field">Recovery phrase<textarea readOnly value={exportedPhrase} rows={3} spellCheck={false} /></label>
              <button type="button" className="phrase-copy" onClick={() => void navigator.clipboard.writeText(exportedPhrase)
                .then(() => setCopied(true)).catch(() => setError('Clipboard access failed. Select and copy the phrase manually.'))}>
                {copied ? 'Recovery phrase copied' : 'Copy recovery phrase'} <ArrowUpRight size={14} />
              </button>
              {exportedMnemonicPassphrase && <label className="modal-field">BIP39 passphrase<textarea readOnly value={exportedMnemonicPassphrase} rows={2} spellCheck={false} />
                <button type="button" className="phrase-copy" onClick={() => void navigator.clipboard.writeText(exportedMnemonicPassphrase)
                  .then(() => setCopied(true)).catch(() => setError('Clipboard access failed. Select and copy the passphrase manually.'))}>
                  Copy BIP39 passphrase <ArrowUpRight size={14} />
                </button>
              </label>}
              <p className="passphrase-hint">Hidden automatically after 30 seconds or when you close this dialog.</p>
              </SensitiveSecretRegion>
            </>}
          </>}
          <label className="modal-field">{flow === 'create' || flow === 'import' || flow === 'import-key' ? 'Vault passphrase' : 'Confirm vault passphrase'}<input type="password" value={passphrase}
            onChange={event => setPassphrase(event.target.value)} minLength={flow === 'unlock' || flow === 'export-key' || flow === 'export-phrase' ? undefined : 12}
            autoComplete={flow === 'unlock' || flow === 'export-key' || flow === 'export-phrase' ? 'current-password' : 'new-password'}
            placeholder={flow === 'unlock' || flow === 'export-key' || flow === 'export-phrase' ? 'Your wallet passphrase' : 'At least 12 characters'} /></label>
          {(flow === 'create' || flow === 'import' || flow === 'import-key') && <p className="passphrase-hint">This passphrase encrypts the wallet on this device. It cannot recover a lost recovery phrase or private key.</p>}
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="button-secondary" onClick={closeFlow}>Cancel</button>
            <button type="submit" className="button-primary" disabled={!canSubmit}>
              {flow === 'unlock' ? busy ? 'Unlocking…' : 'Unlock wallet'
                : flow === 'export-key' ? exportedKey ? 'Key revealed' : busy ? 'Verifying…' : 'Reveal private key'
                  : flow === 'export-phrase' ? exportedPhrase ? 'Phrase revealed' : busy ? 'Verifying…' : 'Reveal recovery phrase'
                  : busy ? 'Encrypting…' : flow === 'create' ? 'Encrypt & save wallet'
                    : flow === 'import-key' ? 'Import & encrypt key' : 'Restore & encrypt'}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>, document.body)
}

export function LocalWalletSetup({ onSaved, onConnect, compact = false, summary = 'Use a PDAO wallet' }: {
  onSaved: (record: WalletRecord) => void
  onConnect?: () => void
  compact?: boolean
  summary?: string
}) {
  const [action, setAction] = useState<VaultAction | null>(null)
  const controls = <div className="local-wallet-setup">
    <button type="button" className="button-primary" onClick={e => setAction({ mode: 'create', launcher: e.currentTarget })}>Create a PDAO wallet</button>
    <button type="button" className="button-secondary" onClick={e => setAction({ mode: 'import', launcher: e.currentTarget })}>Restore a PDAO wallet</button>
    <button type="button" className="button-secondary" onClick={e => setAction({ mode: 'import-key', launcher: e.currentTarget })}>Import a private key</button>
    {onConnect && <button type="button" className="button-secondary" onClick={onConnect}>Connect another wallet</button>}
    {action && <LocalWalletDialog action={action} onSaved={onSaved} onClose={() => setAction(null)} />}
  </div>
  return compact ? <details className="swap-settings"><summary>{summary}</summary>{controls}</details> : controls
}

export default LocalWalletSetup
