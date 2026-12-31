/// <reference types="chrome" />
import { useEffect, useMemo, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { formatUnits } from 'ethers'
import { PublicKey } from '@solana/web3.js'
import { inspectSolanaDappTransaction, solanaDappLookupTableAddresses, type SolanaDappTransactionReview } from './solanaDappTransaction'
import {
  createAlchemyFirstNativeRpc, nativeIntent, nativeMaximumDebitLabel, nativeAmountLabel,
  prepareNativeReview, reviewedEvmReference, reviewedEvmTransfer, submitNativeTransfer,
  type EvmNetwork, type NativeReview,
} from '../lib/nativeSend'
import { BILLING_API_AUDIENCE } from '../lib/assistantBilling'
import { createJupiterTradeRpc } from '../lib/jupiterTradeRpc'
import { ChromeWalletApiAccess } from './ChromeAskAccess'
import { evmFeeTransactionFields } from '../lib/evmFees'
import { isRpcTokenRequester } from '../../platforms/chrome/dapp-protocol.mjs'
import { extensionBackgroundUrl } from './extensionDappTarget'
import {
  isWalletSessionUnlocked, listWallets, signNativeEvmTransaction, signPreparedSolanaTransaction, signSolanaMessage,
  type PreparedSolanaTransaction, type WalletRecord,
} from '../lib/walletVault'

type QueueItem = {
  id: string
  origin: string
  method: string
  params: unknown[]
  kind: 'connect' | 'transaction' | 'solana-connect' | 'solana-message' | 'solana-transaction'
  chainId?: string
  chain?: string
  account?: string
  createdAt: number
}

const networks: { id: EvmNetwork; chainId: string; label: string }[] = [
  { id: 'ethereum', chainId: '0x1', label: 'Ethereum Mainnet' },
  { id: 'base', chainId: '0x2105', label: 'Base Mainnet' },
  { id: 'arbitrum', chainId: '0xa4b1', label: 'Arbitrum One' },
  { id: 'robinhood', chainId: '0x1237', label: 'Robinhood Chain' },
]

function itemNetwork(item: QueueItem) {
  return networks.find((network) => network.chainId === item.chainId)
}

function displayAddress(value: string) { return `${value.slice(0, 8)}…${value.slice(-6)}` }
function decodeBase64(value: string) { return Uint8Array.from(atob(value), character => character.charCodeAt(0)) }
function encodeBase64(value: Uint8Array) {
  let binary = ''
  for (const byte of value) binary += String.fromCharCode(byte)
  return btoa(binary)
}
function messagePreview(value: string) {
  try {
    const bytes = decodeBase64(value)
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return /^[\p{L}\p{N}\p{P}\p{Z}\p{S}\r\n\t]*$/u.test(text) ? text : undefined
  } catch { return undefined }
}

async function getQueue(): Promise<QueueItem[]> {
  const response = await chrome.runtime.sendMessage({ type: 'PDAO_DAPP_GET_QUEUE' })
  if (!response?.ok || !Array.isArray(response.items)) throw new Error('Could not read the dApp approval queue.')
  return response.items as QueueItem[]
}

async function decide(message: Record<string, unknown>) {
  const response = await chrome.runtime.sendMessage({ type: 'PDAO_DAPP_DECIDE', ...message })
  if (!response?.ok) throw new Error(typeof response?.error === 'string' ? response.error : 'The approval request is no longer available.')
}

export function ChromeDappApproval() {
  const { getAccessTokenSilently } = useAuth0()
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [wallets, setWallets] = useState<WalletRecord[]>([])
  const [walletId, setWalletId] = useState('')
  const [solanaWalletId, setSolanaWalletId] = useState('')
  const [networkId, setNetworkId] = useState('0x1')
  const [passphrase, setPassphrase] = useState('')
  const [review, setReview] = useState<NativeReview | null>(null)
  const [solanaReview, setSolanaReview] = useState<SolanaDappTransactionReview | null>(null)
  const [solanaReviewAttempt, setSolanaReviewAttempt] = useState(0)
  const [solanaReviewLoading, setSolanaReviewLoading] = useState(false)
  const [acknowledgedUnknownProgram, setAcknowledgedUnknownProgram] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const item = queue[0]
  const rpc = useMemo(() => createAlchemyFirstNativeRpc(getAccessTokenSilently), [getAccessTokenSilently])
  const solanaTradeRpc = useMemo(() => createJupiterTradeRpc(
    options => getAccessTokenSilently(options), globalThis.window?.PDAO_CONFIG?.walletApi, true,
  ), [getAccessTokenSilently])

  useEffect(() => {
    const backgroundUrl = extensionBackgroundUrl(window.location.protocol).catch(() => undefined)
    const listener = (message: { type?: string }, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => {
      if (message?.type !== 'PDAO_DAPP_GET_RPC_TOKEN') return
      void backgroundUrl.then(url => {
        if (!url || !isRpcTokenRequester(sender, chrome.runtime.id, url)) throw new Error('Untrusted background request')
        return getAccessTokenSilently({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
      })
        .then((token) => sendResponse(typeof token === 'string' ? { ok: true, token } : { ok: false }))
        .catch(() => sendResponse({ ok: false }))
      return true
    }
    chrome.runtime.onMessage.addListener(listener)
    return () => chrome.runtime.onMessage.removeListener(listener)
  }, [getAccessTokenSilently])

  const availableWallets = useMemo(() => wallets.filter((wallet) => wallet.evmAddress), [wallets])
  const availableSolanaWallets = useMemo(() => wallets.filter((wallet) => wallet.solanaAddress), [wallets])
  const selectedWallet = item?.kind === 'transaction' && item.account
    ? availableWallets.find((wallet) => wallet.evmAddress.toLowerCase() === item.account?.toLowerCase())
    : availableWallets.find((wallet) => wallet.id === walletId)
  const selectedSolanaWallet = item?.kind === 'solana-message' || item?.kind === 'solana-transaction'
    ? availableSolanaWallets.find((wallet) => wallet.solanaAddress === item.account)
    : availableSolanaWallets.find((wallet) => wallet.id === solanaWalletId)
  const tx = item?.kind === 'transaction' ? item.params[0] as Record<string, unknown> | undefined : undefined
  const network = item?.kind === 'transaction' ? itemNetwork(item) : networks.find((entry) => entry.chainId === networkId)
  const signingWallet = item?.kind.startsWith('solana-') ? selectedSolanaWallet : selectedWallet
  const isUnlocked = signingWallet ? isWalletSessionUnlocked(signingWallet.id) : false

  async function refresh() {
    const [items, records] = await Promise.all([getQueue(), listWallets()])
    setQueue(items)
    setWallets(records)
    setWalletId((current) => records.some((record) => record.id === current && record.evmAddress) ? current : records.find((record) => record.evmAddress)?.id ?? '')
    setSolanaWalletId((current) => records.some((record) => record.id === current && record.solanaAddress) ? current : records.find((record) => record.solanaAddress)?.id ?? '')
  }

  useEffect(() => {
    let active = true
    const update = () => { void Promise.all([getQueue(), listWallets()]).then(([items, records]) => {
      if (!active) return
      setQueue(items); setWallets(records)
      setWalletId((current) => records.some((record) => record.id === current && record.evmAddress) ? current : records.find((record) => record.evmAddress)?.id ?? '')
      setSolanaWalletId((current) => records.some((record) => record.id === current && record.solanaAddress) ? current : records.find((record) => record.solanaAddress)?.id ?? '')
    }).catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : 'Could not load the PDAO approval screen.') }) }
    const listener = (message: { type?: string }) => { if (message?.type === 'PDAO_DAPP_QUEUE_UPDATED') update() }
    chrome.runtime.onMessage.addListener(listener)
    update()
    return () => { active = false; chrome.runtime.onMessage.removeListener(listener) }
  }, [])

  useEffect(() => {
    setReview(null); setSolanaReview(null); setAcknowledgedUnknownProgram(false); setPassphrase(''); setNotice(''); setError('')
    if (item?.kind !== 'solana-transaction' || !item.account || typeof item.params[2] !== 'string') return
    let active = true
    const transactionBase64 = item.params[2]
    const expectedSigner = item.account
    setSolanaReviewLoading(true)
    void (async () => {
      try {
        const lookupAddresses = solanaDappLookupTableAddresses(transactionBase64)
        const connection = solanaTradeRpc.connection()
        const lookupTables = await Promise.all(lookupAddresses.map(async address => {
          const key = new PublicKey(address)
          const { value } = await connection.getAddressLookupTable(key, { commitment: 'confirmed' })
          if (!value || value.key.toBase58() !== address) throw new Error('A referenced Solana address table is unavailable. Request a fresh transaction from this site.')
          return value
        }))
        const prepared = inspectSolanaDappTransaction(transactionBase64, expectedSigner, lookupTables)
        const stillPending = (await getQueue()).some(candidate => candidate.id === item.id)
        if (!stillPending) throw new Error('This dApp request expired before its accounts could be reviewed.')
        if (active) setSolanaReview(prepared)
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'PDAO could not review this Solana transaction.')
      } finally {
        if (active) setSolanaReviewLoading(false)
      }
    })()
    return () => { active = false }
  }, [item?.id, solanaReviewAttempt, solanaTradeRpc])

  async function reject() {
    if (!item || busy) return
    setBusy(true); setError('')
    try { await decide({ id: item.id, action: 'reject' }); await refresh(); setNotice('Request rejected.') }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not reject this request.') }
    finally { setBusy(false) }
  }

  async function approveConnection() {
    if (!item || item.kind !== 'connect' || !selectedWallet || !network || busy) return
    setBusy(true); setError('')
    try {
      await decide({ id: item.id, action: 'approve', account: selectedWallet.evmAddress, chainId: network.chainId })
      await refresh()
      setNotice(`Connected ${displayAddress(selectedWallet.evmAddress)} to ${item.origin} for this tab.`)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not approve this connection.') }
    finally { setBusy(false) }
  }

  async function approveSolanaConnection() {
    if (!item || item.kind !== 'solana-connect' || !selectedSolanaWallet || busy) return
    setBusy(true); setError('')
    try {
      await decide({ id: item.id, action: 'approve', account: selectedSolanaWallet.solanaAddress })
      await refresh()
      setNotice(`Connected ${displayAddress(selectedSolanaWallet.solanaAddress)} to ${item.origin} for this tab.`)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not connect the Solana account.') }
    finally { setBusy(false) }
  }

  async function approveSolanaSignature() {
    if (!item || !['solana-message', 'solana-transaction'].includes(item.kind) || !selectedSolanaWallet || busy) return
    if (item.kind === 'solana-transaction' && !solanaReview) return
    if (solanaReview?.instructions.some(instruction => instruction.requiresAttention) && !acknowledgedUnknownProgram) return
    setBusy(true); setError(''); setNotice('Checking the request and preparing the signature…')
    try {
      if (!(await getQueue()).some(candidate => candidate.id === item.id)) throw new Error('This dApp request expired before it could be signed.')
      let result: unknown
      if (item.kind === 'solana-message') {
        const encodedMessage = item.params[1]
        if (typeof encodedMessage !== 'string') throw new Error('The dApp message request is invalid.')
        const message = decodeBase64(encodedMessage)
        const signature = await signSolanaMessage(selectedSolanaWallet, passphrase || undefined, message, selectedSolanaWallet.solanaAddress)
        result = { signedMessage: encodedMessage, signature: encodeBase64(signature) }
        signature.fill(0)
      } else {
        const transactionBase64 = item.params[2]
        if (typeof transactionBase64 !== 'string' || !solanaReview) throw new Error('The dApp transaction could not be reviewed.')
        const prepared: PreparedSolanaTransaction = {
          transactionBase64, version: solanaReview.version === 0 ? 'v0' : 'legacy', requiredSigners: solanaReview.requiredSigners,
        }
        result = await signPreparedSolanaTransaction(selectedSolanaWallet, passphrase || undefined, prepared, selectedSolanaWallet.solanaAddress)
      }
      if (!(await getQueue()).some(candidate => candidate.id === item.id)) throw new Error('This dApp request expired before the signature could be returned.')
      await decide({ id: item.id, action: 'approve', result })
      setPassphrase(''); await refresh()
      setNotice(item.kind === 'solana-message' ? 'Message signed for this dApp.' : 'Transaction signed and returned to the dApp. PDAO did not submit it.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not sign this Solana request.') }
    finally { setBusy(false) }
  }

  async function prepareReview() {
    if (!item || item.kind !== 'transaction' || !tx || !network || !selectedWallet || !item.account || busy) return
    setBusy(true); setError(''); setNotice('Preparing a transfer review from the selected network…')
    try {
      if (selectedWallet.evmAddress.toLowerCase() !== item.account.toLowerCase() || String(tx.from).toLowerCase() !== item.account.toLowerCase()) {
        throw new Error('The requested account does not match this local wallet.')
      }
      const value = BigInt(String(tx.value))
      const amount = formatUnits(value, 18)
      const intent = nativeIntent(`dapp:${item.id}`, 'evm', item.account, String(tx.to), amount, network.id)
      const prepared = await prepareNativeReview(rpc, intent)
      setReview(prepared)
      setNotice('Review the destination, amount, network, and estimated fee before approving.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not prepare a safe transfer review.') }
    finally { setBusy(false) }
  }

  async function approveTransaction() {
    if (!item || item.kind !== 'transaction' || !review || review.chain !== 'evm' || !network || !selectedWallet || busy) return
    setBusy(true); setError(''); setNotice('Signing and submitting the reviewed transfer…')
    try {
      const current = await getQueue()
      if (!current.some((candidate) => candidate.id === item.id)) throw new Error('This dApp request expired before it could be signed.')
      const prepared = review
      const { to, value, data } = reviewedEvmTransfer(prepared)
      const wire = await signNativeEvmTransaction(selectedWallet, passphrase || undefined, {
        to, value, data, gasLimit: prepared.gas, ...evmFeeTransactionFields(prepared.fee),
        chainId: network.id === 'ethereum' ? 1 : network.id === 'base' ? 8453 : network.id === 'arbitrum' ? 42161 : 4663,
        nonce: prepared.nonce,
      })
      const pending = await submitNativeTransfer({
        rpc, review: prepared, storage: window.localStorage,
        async assertCurrent() {
          if (!(await getQueue()).some((candidate) => candidate.id === item.id)) throw new Error('This dApp request expired before submission.')
        },
        sign: async () => ({ wire, reference: reviewedEvmReference(prepared, wire) }),
        onPending() {},
      })
      if (!pending.reference || !pending.acknowledged) {
        await decide({ id: item.id, action: 'uncertain' })
        throw new Error('Network submission could not be confirmed. Check the pending transfer in PDAO before retrying.')
      }
      await decide({ id: item.id, action: 'approve', result: pending.reference })
      setPassphrase(''); setReview(null); await refresh()
      setNotice(`Transfer submitted: ${pending.reference}`)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not complete the reviewed transfer.') }
    finally { setBusy(false) }
  }

  return <main className="dapp-approval-page">
    <header><span className="dapp-approval-mark">P</span><div><p>EXTERNAL APP REQUEST</p><h1>PDAO Wallet review</h1></div></header>
    <ChromeWalletApiAccess />
    {!item ? <section className="dapp-approval-card"><h2>No pending requests</h2><p>When a dApp asks to connect or send a native transfer, review it here.</p></section> : <>
      <section className="dapp-approval-card">
        <p className="dapp-approval-eyebrow">{item.kind === 'connect' || item.kind === 'solana-connect' ? 'Connection request' : item.kind === 'solana-message' ? 'Message signing request' : 'Transaction request'}</p>
        <h2>{item.origin}</h2>
        <p className="dapp-approval-caption">This approval is limited to the active tab for this site. Other sites and tabs remain disconnected.</p>
        {item.kind === 'connect' ? <>
          <label>Choose a local EVM wallet<select value={walletId} onChange={(event) => setWalletId(event.target.value)} disabled={busy}>
            {!availableWallets.length && <option value="">No local EVM wallet found</option>}
            {availableWallets.map((wallet) => <option key={wallet.id} value={wallet.id}>PDAO Wallet · {displayAddress(wallet.evmAddress)}</option>)}
          </select></label>
          <label>Network<select value={networkId} onChange={(event) => setNetworkId(event.target.value)} disabled={busy}>
            {networks.map((entry) => <option key={entry.chainId} value={entry.chainId}>{entry.label}</option>)}
          </select></label>
          <p className="dapp-approval-caption">Connecting shares only the selected public address. It does not authorize a transaction.</p>
          <div className="dapp-approval-actions"><button type="button" className="button-secondary" onClick={() => void reject()} disabled={busy}>Reject</button>
            <button type="button" className="button-primary" onClick={() => void approveConnection()} disabled={busy || !selectedWallet}>Connect this tab</button></div>
        </> : item.kind === 'solana-connect' ? <>
          <label>Choose a local Solana wallet<select value={solanaWalletId} onChange={(event) => setSolanaWalletId(event.target.value)} disabled={busy}>
            {!availableSolanaWallets.length && <option value="">No local Solana wallet found</option>}
            {availableSolanaWallets.map((wallet) => <option key={wallet.id} value={wallet.id}>PDAO Wallet · {displayAddress(wallet.solanaAddress)}</option>)}
          </select></label>
          <p className="dapp-approval-caption">Connecting shares the selected public address with this site for the active tab. It does not authorize signing.</p>
          <div className="dapp-approval-actions"><button type="button" className="button-secondary" onClick={() => void reject()} disabled={busy}>Reject</button>
            <button type="button" className="button-primary" onClick={() => void approveSolanaConnection()} disabled={busy || !selectedSolanaWallet}>Connect this tab</button></div>
        </> : item.kind.startsWith('solana-') ? <>
          <div className="dapp-approval-facts">
            <div><span>Network</span><b>Solana Mainnet</b></div>
            <div><span>Account</span><code>{item.account ? displayAddress(item.account) : 'Unknown account'}</code></div>
            <div><span>Request</span><b>{item.kind === 'solana-message' ? 'Sign message' : 'Sign transaction'}</b></div>
            {item.kind === 'solana-message' && typeof item.params[1] === 'string' && <div><span>Message size</span><b>{decodeBase64(item.params[1]).byteLength} bytes</b></div>}
          </div>
          {item.kind === 'solana-message' && typeof item.params[1] === 'string' && <div className="dapp-approval-review">
            <h3>Message requested by this site</h3>
            {messagePreview(item.params[1]) !== undefined
              ? <pre className="dapp-approval-message">{messagePreview(item.params[1])}</pre>
              : <p>Binary message · Base64: <code>{item.params[1]}</code></p>}
            <p>Only the message above is signed. Never sign a message containing recovery words or private keys.</p>
          </div>}
          {item.kind === 'solana-transaction' && solanaReview && <div className="dapp-approval-review">
            <h3>Transaction requested by this site</h3>
            <div><span>Fee payer</span><code>{solanaReview.feePayer}</code></div>
            <ol className="dapp-solana-instructions">{solanaReview.instructions.map((instruction, index) => <li key={`${instruction.programId}:${index}`}>
              <b>{index + 1}. {instruction.summary}</b><span>{instruction.programName}</span>
              <details><summary>Show transaction details</summary>
                <p>Program address · <code>{instruction.programId}</code></p>
                <p>{instruction.accounts.length} account{instruction.accounts.length === 1 ? '' : 's'}</p>
                <ul>{instruction.accounts.map((account, accountIndex) => <li key={`${account}:${accountIndex}`}><code>{account}</code></li>)}</ul>
                <p>Instruction data · <code>{instruction.dataHex || '(empty)'}</code></p>
              </details>
            </li>)}</ol>
            {solanaReview.instructions.some(instruction => instruction.requiresAttention) && <label className="dapp-approval-check">
              <input type="checkbox" checked={acknowledgedUnknownProgram} onChange={(event) => setAcknowledgedUnknownProgram(event.target.checked)} disabled={busy} />
              <span>I understand PDAO cannot fully explain every part of this transaction and still want to sign it.</span>
            </label>}
            <details><summary>More information</summary>
              <p>Format: {solanaReview.version === 0 ? 'Version 0' : 'Legacy'} · Required signers: {solanaReview.requiredSigners.length}</p>
              <p>Recent blockhash · <code>{solanaReview.recentBlockhash}</code></p>
              {solanaReview.hasAddressLookupTables && <p>Address tables resolved: {solanaReview.lookupTableAddresses.length}</p>}
              {solanaReview.lookupTableAddresses.map(address => <p key={address}><code>{address}</code></p>)}
            </details>
            <p>This returns the signed transaction to the site. PDAO does not broadcast it. The site may still submit it after you sign.</p>
          </div>}
          {selectedSolanaWallet && !isUnlocked && <label>Wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} /></label>}
          <div className="dapp-approval-actions"><button type="button" className="button-secondary" onClick={() => void reject()} disabled={busy}>Reject</button>
            {item.kind === 'solana-transaction'
              ? <>
                {!solanaReview && <button type="button" className="button-secondary" onClick={() => { setError(''); setSolanaReviewAttempt(value => value + 1) }} disabled={busy || solanaReviewLoading}>{solanaReviewLoading ? 'Loading transaction details…' : 'Load transaction details'}</button>}
                <button type="button" className="button-primary" onClick={() => void approveSolanaSignature()} disabled={busy || solanaReviewLoading || !selectedSolanaWallet || !solanaReview || !isUnlocked && !passphrase || solanaReview.instructions.some(instruction => instruction.requiresAttention) && !acknowledgedUnknownProgram}>Sign and return</button>
              </>
              : <button type="button" className="button-primary" onClick={() => void approveSolanaSignature()} disabled={busy || !selectedSolanaWallet || !isUnlocked && !passphrase}>Sign message</button>}
          </div>
        </> : <>
          <div className="dapp-approval-facts">
            <div><span>Method</span><b>Native EVM transfer</b></div>
            <div><span>Network</span><b>{network?.label ?? 'Unsupported network'}</b></div>
            <div><span>From</span><code>{item.account ? displayAddress(item.account) : 'Unknown account'}</code></div>
            <div><span>To</span><code>{typeof tx?.to === 'string' ? tx.to : 'Invalid recipient'}</code></div>
            <div><span>Amount</span><b>{typeof tx?.value === 'string' ? nativeAmountLabel('evm', BigInt(tx.value), network?.id ?? 'ethereum') : 'Invalid amount'}</b></div>
          </div>
          {!selectedWallet && <p className="dapp-approval-error" role="alert">The connected EVM account is no longer available in this local wallet vault.</p>}
          {!review && <button type="button" className="button-secondary" onClick={() => void prepareReview()} disabled={busy || !selectedWallet || !network}>Prepare PDAO review</button>}
          {review?.chain === 'evm' && <div className="dapp-approval-review">
            <h3>Estimated before signature</h3>
            <div><span>Network fee</span><b>{nativeAmountLabel('evm', review.feeUnits, network?.id ?? 'ethereum')}</b></div>
            <div><span>Maximum debit</span><b>{nativeMaximumDebitLabel(review)}</b></div>
            {selectedWallet && !isUnlocked && <label>Wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} /></label>}
            <p>Only the reviewed native transfer is signed. PDAO does not expose your key to this site.</p>
          </div>}
          <div className="dapp-approval-actions"><button type="button" className="button-secondary" onClick={() => void reject()} disabled={busy}>Reject</button>
            {review ? <button type="button" className="button-primary" onClick={() => void approveTransaction()} disabled={busy || (!isUnlocked && !passphrase)}>Approve and send</button>
              : <button type="button" className="button-primary" onClick={() => void prepareReview()} disabled={busy || !selectedWallet || !network}>Review transfer</button>}</div>
        </>}
      </section>
      {queue.length > 1 && <p className="dapp-approval-queue">{queue.length - 1} more request{queue.length === 2 ? '' : 's'} waiting for review.</p>}
    </>}
    {(notice || error) && <p className={error ? 'dapp-approval-error' : 'dapp-approval-status'} role={error ? 'alert' : 'status'}>{error || notice}</p>}
  </main>
}
