/// <reference types="chrome" />
import { useEffect, useMemo, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { formatUnits } from 'ethers'
import {
  createAlchemyFirstNativeRpc, nativeIntent, nativeMaximumDebitLabel, nativeAmountLabel,
  prepareNativeReview, reviewedEvmReference, reviewedEvmTransfer, submitNativeTransfer,
  type EvmNetwork, type NativeReview,
} from '../lib/nativeSend'
import { BILLING_API_AUDIENCE } from '../lib/assistantBilling'
import { ChromeWalletApiAccess } from './ChromeAskAccess'
import { evmFeeTransactionFields } from '../lib/evmFees'
import { isWalletSessionUnlocked, listWallets, signNativeEvmTransaction, type WalletRecord } from '../lib/walletVault'

type QueueItem = {
  id: string
  origin: string
  method: string
  params: unknown[]
  kind: 'connect' | 'transaction'
  chainId?: string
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
  const [networkId, setNetworkId] = useState('0x1')
  const [passphrase, setPassphrase] = useState('')
  const [review, setReview] = useState<NativeReview | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const item = queue[0]
  const rpc = useMemo(() => createAlchemyFirstNativeRpc(getAccessTokenSilently), [getAccessTokenSilently])

  useEffect(() => {
    const approvalUrl = `${chrome.runtime.getURL('index.html')}#dapp-approval`
    const listener = (message: { type?: string }, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => {
      if (message?.type !== 'PDAO_DAPP_GET_RPC_TOKEN' || sender.id !== chrome.runtime.id || sender.url !== approvalUrl) return
      void getAccessTokenSilently({ authorizationParams: { audience: BILLING_API_AUDIENCE } })
        .then((token) => sendResponse(typeof token === 'string' ? { ok: true, token } : { ok: false }))
        .catch(() => sendResponse({ ok: false }))
      return true
    }
    chrome.runtime.onMessage.addListener(listener)
    return () => chrome.runtime.onMessage.removeListener(listener)
  }, [getAccessTokenSilently])

  const availableWallets = useMemo(() => wallets.filter((wallet) => wallet.evmAddress), [wallets])
  const selectedWallet = item?.kind === 'transaction' && item.account
    ? availableWallets.find((wallet) => wallet.evmAddress.toLowerCase() === item.account?.toLowerCase())
    : availableWallets.find((wallet) => wallet.id === walletId)
  const tx = item?.kind === 'transaction' ? item.params[0] as Record<string, unknown> | undefined : undefined
  const network = item?.kind === 'transaction' ? itemNetwork(item) : networks.find((entry) => entry.chainId === networkId)
  const isUnlocked = selectedWallet ? isWalletSessionUnlocked(selectedWallet.id) : false

  async function refresh() {
    const [items, records] = await Promise.all([getQueue(), listWallets()])
    setQueue(items)
    setWallets(records)
    setWalletId((current) => records.some((record) => record.id === current && record.evmAddress) ? current : records.find((record) => record.evmAddress)?.id ?? '')
  }

  useEffect(() => {
    let active = true
    const update = () => { void Promise.all([getQueue(), listWallets()]).then(([items, records]) => {
      if (!active) return
      setQueue(items); setWallets(records)
      setWalletId((current) => records.some((record) => record.id === current && record.evmAddress) ? current : records.find((record) => record.evmAddress)?.id ?? '')
    }).catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : 'Could not load the PDAO approval screen.') }) }
    const listener = (message: { type?: string }) => { if (message?.type === 'PDAO_DAPP_QUEUE_UPDATED') update() }
    chrome.runtime.onMessage.addListener(listener)
    update()
    return () => { active = false; chrome.runtime.onMessage.removeListener(listener) }
  }, [])

  useEffect(() => { setReview(null); setPassphrase(''); setNotice(''); setError('') }, [item?.id])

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
        <p className="dapp-approval-eyebrow">{item.kind === 'connect' ? 'Connection request' : 'Transaction request'}</p>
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
