import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, Network, Split } from 'lucide-react'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import { authorizeRstDistribution, createRstDistributionRule, previewRstDistribution, signExternalRstPreview, type RstAuthorization, type RstPreview } from './lib/rstDistribution'
import type { WalletRecord } from './lib/walletVault'
import { useWalletSessionUnlocked } from './useWalletSessionUnlocked'
import './RstDistribution.css'

type ExternalPayer = Extract<ConnectedExternalWallet, { chain: 'solana' }>
type Props = {
  payer?: string; localPayer?: WalletRecord; externalPayer?: ExternalPayer
  onOpenWallets: () => void; onToast: (message: string) => void
}

const short = (value: string) => `${value.slice(0, 7)}…${value.slice(-5)}`
const usdc = (baseUnits: string) => (Number(baseUnits) / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 6 })

export default function RstDistribution({ payer, localPayer, externalPayer, onOpenWallets, onToast }: Props) {
  const [amount, setAmount] = useState('100')
  const [recipient1, setRecipient1] = useState('')
  const [recipient2, setRecipient2] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [preview, setPreview] = useState<RstPreview>()
  const [receipt, setReceipt] = useState<RstAuthorization>()
  const [busy, setBusy] = useState<'review' | 'sign'>()
  const [error, setError] = useState('')
  const pending = useRef<AbortController | undefined>(undefined)
  const localUnlocked = useWalletSessionUnlocked(localPayer?.id)

  useEffect(() => {
    pending.current?.abort(); pending.current = undefined
    setPreview(undefined); setReceipt(undefined); setPassphrase(''); setError('')
  }, [payer, localPayer?.id, externalPayer?.id])
  useEffect(() => () => pending.current?.abort(), [])

  async function review() {
    if (!payer || busy) return
    const controller = new AbortController(); pending.current = controller; setBusy('review'); setError(''); setReceipt(undefined)
    try {
      const rule = createRstDistributionRule(payer, amount, recipient1.trim(), recipient2.trim())
      const next = await previewRstDistribution(rule, controller.signal)
      if (!controller.signal.aborted) setPreview(next)
    } catch (value) {
      if (!controller.signal.aborted) setError(value instanceof Error ? value.message : 'The RST rule could not be reviewed.')
    } finally {
      if (pending.current === controller) pending.current = undefined
      setBusy(undefined)
    }
  }

  async function sign() {
    if (!payer || !preview || busy) return
    const reviewed = preview
    const controller = new AbortController(); pending.current = controller; setBusy('sign'); setError('')
    try {
      let signature: Uint8Array
      if (localPayer) {
        const vault = await import('./lib/walletVault')
        signature = await vault.signSolanaMessage(localPayer, localUnlocked ? undefined : passphrase || undefined,
          Uint8Array.from(atob(reviewed.signing_message_base64), character => character.charCodeAt(0)), payer)
      } else if (externalPayer) signature = await signExternalRstPreview(externalPayer, reviewed)
      else throw new Error('Select a Solana payer before authorising the RST rule.')
      controller.signal.throwIfAborted()
      const authorised = await authorizeRstDistribution(reviewed, signature, controller.signal)
      if (!controller.signal.aborted) {
        setReceipt(authorised); setPassphrase(''); onToast('RST distribution authorised and receipt created.')
      }
    } catch (value) {
      if (!controller.signal.aborted) setError(value instanceof Error ? value.message : 'The RST authorisation could not be completed.')
    } finally {
      if (pending.current === controller) pending.current = undefined
      setBusy(undefined)
    }
  }

  return <section className="rst-distribution card-surface" aria-labelledby="rst-distribution-title">
    <div className="rst-heading"><div><span className="rst-kicker">PDAO × RST</span><h3 id="rst-distribution-title">Programmable USDC distribution</h3>
      <p>RST calculates and verifies the 80/20 rule. PDAO Wallet binds your signature to the exact rule and PrivatePAY settlement terms.</p></div><Split aria-hidden="true" /></div>
    {!payer ? <button type="button" className="button-primary" onClick={onOpenWallets}>Connect a Solana wallet</button> : <>
      <div className="rst-payer"><Network size={15} /><span>Payer</span><b>{short(payer)}</b></div>
      <div className="rst-grid">
        <label>USDC amount<input inputMode="decimal" value={amount} disabled={Boolean(busy)} onChange={event => { setAmount(event.target.value); setPreview(undefined); setReceipt(undefined) }} /></label>
        <label>Recipient 1 · 80%<input spellCheck={false} value={recipient1} disabled={Boolean(busy)} onChange={event => { setRecipient1(event.target.value); setPreview(undefined); setReceipt(undefined) }} placeholder="Solana address" /></label>
        <label>Recipient 2 · 20%<input spellCheck={false} value={recipient2} disabled={Boolean(busy)} onChange={event => { setRecipient2(event.target.value); setPreview(undefined); setReceipt(undefined) }} placeholder="Solana address" /></label>
      </div>
      {!preview && <button type="button" className="button-primary" disabled={Boolean(busy) || !recipient1 || !recipient2} onClick={() => void review()}>{busy === 'review' ? 'Calculating…' : 'Calculate & review rule'}</button>}
      {preview && <div className="rst-review" aria-label="RST distribution review">
        <div><span>Recipient 1</span><b>{usdc(preview.plan.recipients[0]!.amount_base_units)} USDC</b><small>{short(preview.plan.recipients[0]!.address)}</small></div>
        <div><span>Recipient 2</span><b>{usdc(preview.plan.recipients[1]!.amount_base_units)} USDC</b><small>{short(preview.plan.recipients[1]!.address)}</small></div>
        <p><code>rule {preview.challenge.rule_hash.slice(0, 16)}…</code><code>plan {preview.challenge.plan_hash.slice(0, 16)}…</code></p>
        {localPayer && !localUnlocked && <label>Wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} disabled={Boolean(busy)} onChange={event => setPassphrase(event.target.value)} /></label>}
        {!receipt && <div className="rst-actions"><button type="button" className="button-secondary" disabled={Boolean(busy)} onClick={() => setPreview(undefined)}>Edit rule</button>
          <button type="button" className="button-primary" disabled={Boolean(busy) || Boolean(localPayer && !localUnlocked && !passphrase)} onClick={() => void sign()}>{busy === 'sign' ? 'Authorising…' : 'Authorise exact rule'}</button></div>}
      </div>}
      {receipt && <div className="rst-receipt" role="status"><CheckCircle2 size={20} /><div><b>RST authorisation receipt ready</b><p>{receipt.receipt_id}</p><small>Exact rule and execution plan verified. Atomic PrivatePAY batch activation is pending the provider’s multi-recipient contract.</small></div></div>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </>}
  </section>
}

