import { useEffect, useMemo, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { Check, ChevronDown, Link2, LockKeyhole, ShieldCheck, Unplug, X } from 'lucide-react'
import type { TypedDataField } from 'ethers'
import type { WalletKitTypes } from '@reown/walletkit'
import type { WalletRecord } from './lib/walletVault'
import { walletConnectApprovalKey, resolveWalletConnectApproval, type PendingWalletConnectApproval } from './lib/walletConnectApprovalQueue'
import { previewWalletConnectMessage, walletConnectMessageBytes } from './lib/walletConnectMessage'
import { buildPdaoWalletKitNamespaces, listPdaoWalletKitOptionalScopes, walletKitRequestDetails } from './lib/walletConnectWalletKit'
import { displayWalletKitActions, displayWalletKitNetworks } from './lib/walletConnectPermissionCopy'
import { createAlchemyFirstNativeRpc } from './lib/nativeSend'
import {
  isWalletConnectSessionTopicRetired, parseWalletConnectEvmRequest, prepareWalletConnectEvmReview, pruneWalletConnectTransactionJournal,
  retireWalletConnectSessionTopic, submitWalletConnectEvmTransaction,
  walletConnectNetwork, walletConnectTransactionSummary, type WalletConnectEvmReview,
} from './lib/walletConnectTransaction'
import './WalletConnectDappAccess.css'

type WalletKitClient = Awaited<ReturnType<typeof import('./lib/walletConnectWalletKitClient').createPdaoWalletKitClient>>
type SessionProposal = WalletKitTypes.SessionProposal
type SessionRequest = WalletKitTypes.SessionRequest
type SessionDelete = WalletKitTypes.SessionDelete
type PendingApproval = PendingWalletConnectApproval

const clients = new Map<string, Promise<WalletKitClient>>()

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function requestChain(value: unknown) {
  if (typeof value !== 'string' || !/^eip155:\d+$/.test(value) ||
    !['eip155:1', 'eip155:8453', 'eip155:42161', 'eip155:4663', 'eip155:5042'].includes(value)) {
    throw new Error('This wallet cannot respond on the app’s requested network.')
  }
  return value
}

function displayRequestChain(value: unknown) {
  try {
    const network = walletConnectNetwork(requestChain(value))
    return { ethereum: 'Ethereum', base: 'Base', arbitrum: 'Arbitrum', robinhood: 'Robinhood', arc: 'Arc' }[network]
  } catch { return 'Unsupported network' }
}

function readTypedData(value: unknown, chain: string) {
  let parsed: unknown = value
  if (typeof value === 'string') {
    if (value.length > 32_768) throw new Error('This typed-data request is too large to review safely.')
    try { parsed = JSON.parse(value) } catch { throw new Error('This app sent invalid typed data.') }
  }
  let serialized: string
  try { serialized = JSON.stringify(parsed) } catch { throw new Error('This app sent invalid typed data.') }
  if (serialized.length > 32_768) throw new Error('This typed-data request is too large to review safely.')
  const typed = recordValue(parsed)
  const domain = recordValue(typed?.domain)
  const types = recordValue(typed?.types)
  const message = recordValue(typed?.message)
  if (!typed || !domain || !types || !message || typeof typed.primaryType !== 'string') {
    throw new Error('This app sent incomplete typed data.')
  }
  const chainId = chain.split(':')[1]
  if (domain.chainId !== undefined) {
    try {
      if (BigInt(domain.chainId as string | number | bigint) !== BigInt(chainId)) {
        throw new Error('The typed-data network does not match the connected app network.')
      }
    } catch (reason) {
      if (reason instanceof Error && reason.message.includes('typed-data network')) throw reason
      throw new Error('This app sent an invalid typed-data network.')
    }
  }
  const cleanTypes: Record<string, TypedDataField[]> = {}
  for (const [name, fields] of Object.entries(types)) {
    if (name === 'EIP712Domain') continue
    if (!Array.isArray(fields) || fields.some(field => {
      const item = recordValue(field)
      return !item || typeof item.name !== 'string' || typeof item.type !== 'string'
    })) throw new Error('This app sent invalid typed-data fields.')
    cleanTypes[name] = fields as TypedDataField[]
  }
  if (!Object.prototype.hasOwnProperty.call(cleanTypes, typed.primaryType)) {
    throw new Error('This app sent typed data with an unknown primary type.')
  }
  return { domain, types: cleanTypes, value: message, preview: JSON.stringify(parsed, null, 2) }
}

export function WalletConnectDappAccess({ visible, projectId, initialUri, onToast }: {
  visible: boolean
  projectId?: string
  initialUri?: string
  onToast?: (message: string) => void
}) {
  const { getAccessTokenSilently } = useAuth0()
  const rpc = useMemo(() => createAlchemyFirstNativeRpc(getAccessTokenSilently), [getAccessTokenSilently])
  const [records, setRecords] = useState<WalletRecord[]>([])
  const [walletId, setWalletId] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [walletUnlocked, setWalletUnlocked] = useState(false)
  const [kit, setKit] = useState<WalletKitClient>()
  const [kitWalletId, setKitWalletId] = useState('')
  const [pairingUri, setPairingUri] = useState(initialUri ?? '')
  const [dappAccessOpen, setDappAccessOpen] = useState(() => Boolean(initialUri?.trim()))
  const [approvalQueue, setApprovalQueue] = useState<PendingApproval[]>([])
  const [processingApprovalKey, setProcessingApprovalKey] = useState('')
  const processingApprovalRef = useRef('')
  const [selectedOptionalScopes, setSelectedOptionalScopes] = useState<string[]>([])
  const [transactionReview, setTransactionReview] = useState<WalletConnectEvmReview>()
  const [transactionPreparationError, setTransactionPreparationError] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [sessions, setSessions] = useState<Record<string, { topic: string; name: string; url: string; chains: string[] }>>({})
  const selected = records.find(record => record.id === walletId)
  const selectedAddress = selected?.evmAddress ?? ''
  const configuredProject = typeof projectId === 'string' && /^[a-f0-9]{32}$/i.test(projectId) ? projectId : ''
  const approval = approvalQueue[0]
  const pendingRequest = approval?.kind === 'request' ? approval.value : undefined
  const pendingProposal = approval?.kind === 'proposal' ? approval.value : undefined
  const pendingMethod = pendingRequest?.params?.request?.method ?? ''
  const pendingParams = pendingRequest?.params?.request?.params
  const typedData = useMemo(() => {
    if (pendingMethod !== 'eth_signTypedData_v4' || !Array.isArray(pendingParams)) return { preview: '', valid: false }
    try { return { preview: readTypedData(pendingParams[1], requestChain(pendingRequest?.params?.chainId)).preview, valid: true } }
    catch { return { preview: 'The typed-data request is invalid and cannot be approved.', valid: false } }
  }, [pendingMethod, pendingParams, pendingRequest?.params?.chainId])
  const personalMessage = useMemo(() => {
    if (pendingMethod !== 'personal_sign' || !Array.isArray(pendingParams)) return undefined
    return personalMessageValue(pendingParams, selectedAddress)
  }, [pendingMethod, pendingParams, selectedAddress])
  const personalMessageValid = useMemo(() => {
    if (personalMessage === undefined) return false
    try { walletConnectMessageBytes(personalMessage); return true } catch { return false }
  }, [personalMessage])
  const transactionSummary = transactionReview ? walletConnectTransactionSummary(transactionReview) : undefined
  const connectedSessionCount = Object.keys(sessions).length
  const connectionSummary = approvalQueue.length > 0
    ? `${approvalQueue.length} app request${approvalQueue.length === 1 ? '' : 's'} waiting for review`
    : connectedSessionCount > 0
      ? `${connectedSessionCount} app${connectedSessionCount === 1 ? '' : 's'} connected`
      : 'Pair a website or app with your wallet'

  useEffect(() => {
    if (initialUri) {
      setPairingUri(initialUri)
      setDappAccessOpen(true)
    }
  }, [initialUri])

  useEffect(() => {
    if (approvalQueue.length > 0 || connectedSessionCount > 0 || error || status) setDappAccessOpen(true)
  }, [approvalQueue.length, connectedSessionCount, error, status])

  const enqueueApproval = (item: PendingApproval) => setApprovalQueue(queue => {
    const duplicate = queue.some(current => current.kind === item.kind && (current.kind === 'request' && item.kind === 'request'
      ? current.value.topic === item.value.topic && current.value.id === item.value.id
      : current.kind === 'proposal' && item.kind === 'proposal' && current.value.id === item.value.id))
    return duplicate ? queue : [...queue, item]
  })
  const resolveApproval = (item: PendingApproval) => {
    setApprovalQueue(queue => resolveWalletConnectApproval(queue, item))
  }
  const runApproval = async (item: PendingApproval, action: () => Promise<void>, failure: (reason: unknown) => string) => {
    const key = walletConnectApprovalKey(item)
    if (processingApprovalRef.current) return
    processingApprovalRef.current = key
    setProcessingApprovalKey(key)
    setError('')
    try {
      await action()
      resolveApproval(item)
    } catch (reason) {
      setError(failure(reason))
    } finally {
      if (processingApprovalRef.current === key) {
        processingApprovalRef.current = ''
        setProcessingApprovalKey('')
      }
    }
  }

  useEffect(() => {
    let active = true
    void import('./lib/walletVault').then(({ listWallets }) => listWallets()).then(rows => {
      if (active) {
        setRecords(rows.filter(row => Boolean(row.evmAddress)))
        setWalletId(current => current || rows.find(row => row.evmAddress)?.id || '')
      }
    }).catch(() => { if (active) setError('Local wallet storage could not be opened on this device.') })
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!walletUnlocked || !walletId) return
    let active = true
    const refresh = async () => {
      const { isWalletSessionUnlocked } = await import('./lib/walletVault')
      if (active && !isWalletSessionUnlocked(walletId)) setWalletUnlocked(false)
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 5_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [walletUnlocked, walletId])

  useEffect(() => { setSelectedOptionalScopes([]) }, [pendingProposal?.id])

  useEffect(() => {
    if (pendingMethod !== 'eth_sendTransaction' || !pendingRequest || !selected) {
      setTransactionReview(undefined)
      setTransactionPreparationError('')
      return
    }
    let active = true
    setTransactionReview(undefined)
    setTransactionPreparationError('Reviewing the transaction and estimated network fee…')
    void (async () => {
      try {
        const chain = requestChain(pendingRequest.params.chainId)
        const network = walletConnectNetwork(chain)
        const request = parseWalletConnectEvmRequest(pendingRequest.params.request, selected.evmAddress, chain)
        const review = await prepareWalletConnectEvmReview(rpc, network, request)
        if (active) { setTransactionReview(review); setTransactionPreparationError('') }
      } catch (reason) {
        if (active) {
          setTransactionReview(undefined)
          setTransactionPreparationError(reason instanceof Error ? reason.message : 'The transaction could not be reviewed safely.')
        }
      }
    })()
    return () => { active = false }
  }, [pendingMethod, pendingRequest?.id, pendingRequest?.topic, pendingRequest?.params.chainId, pendingRequest?.params.request, selected?.evmAddress, rpc])

  useEffect(() => {
    let active = true
    if (!kit || kitWalletId !== walletId) return
    const refresh = () => {
      const activeSessions = kit.getActiveSessions()
      try { pruneWalletConnectTransactionJournal(window.localStorage, walletId) } catch { /* Keep active connections usable; signing still validates the saved history. */ }
      const next: typeof sessions = {}
      for (const [topic, session] of Object.entries(activeSessions)) {
        next[topic] = {
          topic,
          name: session.peer.metadata.name || 'Connected app',
          url: session.peer.metadata.url || '',
          chains: Object.values(session.namespaces).flatMap(namespace => namespace.chains ?? []),
        }
      }
      if (active) setSessions(next)
    }
    const proposalListener = (value: SessionProposal) => { if (active) enqueueApproval({ kind: 'proposal', value }) }
    const requestListener = (value: SessionRequest) => { void handleIncomingRequest(value).catch(() => { if (active) setError('Could not answer the connected app. Its request may have expired.') }) }
    const deleteListener = (event: SessionDelete) => {
      try {
        retireWalletConnectSessionTopic(window.localStorage, event.topic, walletId)
        pruneWalletConnectTransactionJournal(window.localStorage, walletId)
      } catch {
        if (active) setError('Could not safely close this app connection. Reopen the wallet before approving another request.')
      }
      refresh()
    }
    const expireProposalListener = (event: { id: number }) => {
      if (active) setApprovalQueue(current => current.filter(item => item.kind !== 'proposal' || item.value.id !== event.id))
      refresh()
    }
    const expireRequestListener = (event: { id: number; topic?: string }) => {
      if (active) setApprovalQueue(current => current.filter(item => item.kind !== 'request' || item.value.id !== event.id || Boolean(event.topic && item.value.topic !== event.topic)))
      refresh()
    }
    const handleIncomingRequest = async (event: SessionRequest) => {
      if (isWalletConnectSessionTopicRetired(window.localStorage, event.topic, walletId) || !kit.getActiveSessions()[event.topic]) {
        await rejectRequest(kit, event, 4100, 'This app connection has ended. Reconnect it before sending another request.')
        return
      }
      const method = event.params.request.method
      if (method === 'eth_accounts' || method === 'eth_requestAccounts' || method === 'eth_chainId') {
        const { isWalletSessionUnlocked } = await import('./lib/walletVault')
        if (!isWalletSessionUnlocked(walletId)) {
          await rejectRequest(kit, event, 4100, 'Unlock PDAO Wallet before sharing account access.')
          return
        }
        try {
          const result = readOnlyRequestResult(kit, event, method)
          await kit.respondSessionRequest({ topic: event.topic, response: { id: event.id, jsonrpc: '2.0', result } })
          setStatus('The app requested an account or network already approved for this session.')
        } catch {
          await rejectRequest(kit, event, -32602, 'Request does not match this approved session.')
        }
      } else if (active) enqueueApproval({ kind: 'request', value: event })
    }
    kit.on('session_proposal', proposalListener)
    kit.on('session_request', requestListener)
    kit.on('session_delete', deleteListener)
    kit.on('proposal_expire', expireProposalListener)
    kit.on('session_request_expire', expireRequestListener)
    refresh()
    return () => {
      active = false
      kit.off('session_proposal', proposalListener)
      kit.off('session_request', requestListener)
      kit.off('session_delete', deleteListener)
      kit.off('proposal_expire', expireProposalListener)
      kit.off('session_request_expire', expireRequestListener)
    }
    // Session approval state is intentionally read through functional updates in expiry callbacks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kit, kitWalletId, walletId])

  const unlockAndEnable = async () => {
    setError(''); setStatus('')
    try {
      if (!selected || !configuredProject) throw new Error('Choose an EVM wallet. App connections are unavailable in this version.')
      if (!walletUnlocked) {
        if (!passphrase) throw new Error('Enter this wallet’s passphrase to unlock its encrypted session store.')
        const { unlockWallet } = await import('./lib/walletVault')
        await unlockWallet(selected, passphrase)
        setPassphrase('')
        setWalletUnlocked(true)
      }
      const { isWalletSessionUnlocked } = await import('./lib/walletVault')
      if (!isWalletSessionUnlocked(selected.id)) throw new Error('Unlock the selected wallet again before opening app connections.')
      const { walletConnectMetadataOrigin } = await import('./lib/walletConnectionModes')
      const metadataOrigin = walletConnectMetadataOrigin()
      if (!metadataOrigin) throw new Error('Open PDAO Wallet on a secure HTTPS origin to connect apps.')
      const cacheKey = `${selected.id}:${configuredProject}`
      let pending = clients.get(cacheKey)
      if (!pending) {
        pending = import('./lib/walletConnectWalletKitClient').then(({ createPdaoWalletKitClient }) =>
          createPdaoWalletKitClient({ walletId: selected.id, projectId: configuredProject, metadataOrigin }))
        clients.set(cacheKey, pending)
        pending.catch(() => clients.delete(cacheKey))
      }
      const client = await pending
      setKit(client)
      setKitWalletId(selected.id)
      setSessions(() => {
        const next: typeof sessions = {}
        for (const [topic, session] of Object.entries(client.getActiveSessions())) {
          next[topic] = {
            topic, name: session.peer.metadata.name || 'Connected app', url: session.peer.metadata.url || '',
            chains: Object.values(session.namespaces).flatMap(namespace => namespace.chains ?? []),
          }
        }
        return next
      })
      setStatus('Encrypted app-connection storage is unlocked on this device.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not unlock app connections.') }
  }

  const pair = async () => {
    setError(''); setStatus('')
    try {
      if (!kit || kitWalletId !== walletId) throw new Error('Unlock the selected EVM wallet before connecting an app.')
      const { isWalletSessionUnlocked } = await import('./lib/walletVault')
      if (!isWalletSessionUnlocked(walletId)) throw new Error('Unlock this wallet again before connecting an app.')
      if (!/^wc:[a-f0-9]{64}@2\?/.test(pairingUri.trim())) throw new Error('Paste a valid connection link from the app or website.')
      await kit.pair({ uri: pairingUri.trim() })
      setPairingUri('')
      setStatus('Connection request received. Review the app and requested access before approving it.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not connect this app.') }
  }

  const approveProposal = async () => {
    if (!kit || !pendingProposal || !selected) return
    const item: PendingApproval = { kind: 'proposal', value: pendingProposal }
    await runApproval(item, async () => {
      if (!selectedAddress) throw new Error('Choose an EVM wallet before approving this app.')
      const { isWalletSessionUnlocked } = await import('./lib/walletVault')
      if (!isWalletSessionUnlocked(selected.id)) throw new Error('Unlock this wallet again before approving the app connection.')
      const namespaces = buildPdaoWalletKitNamespaces(pendingProposal.params, { evmAddress: selectedAddress }, selectedOptionalScopes)
      await kit.approveSession({ id: pendingProposal.id, namespaces })
      setStatus('The app connection is active. Signing requests still need separate approval.')
      onToast?.('App connected. Review each signing request before approving it.')
      setSessions(() => {
        const next: typeof sessions = {}
        for (const [topic, session] of Object.entries(kit.getActiveSessions())) next[topic] = {
          topic, name: session.peer.metadata.name || 'Connected app', url: session.peer.metadata.url || '',
          chains: Object.values(session.namespaces).flatMap(namespace => namespace.chains ?? []),
        }
        return next
      })
    }, reason => reason instanceof Error ? reason.message : 'This app requested permissions PDAO cannot approve.')
  }

  const rejectProposal = async () => {
    if (!kit || !pendingProposal) return
    const item: PendingApproval = { kind: 'proposal', value: pendingProposal }
    await runApproval(item, async () => {
      await kit.rejectSession({ id: pendingProposal.id, reason: (await import('@walletconnect/utils')).getSdkError('USER_REJECTED_METHODS') })
      setStatus('The app connection was declined.')
    }, () => 'Could not decline the connection request. It may have expired; wait a moment and try again.')
  }

  const signRequest = async () => {
    if (!kit || !pendingRequest || !selected) return
    const item: PendingApproval = { kind: 'request', value: pendingRequest }
    await runApproval(item, async () => {
      const { method, params } = walletKitRequestDetails(pendingRequest.params.request)
      if (isWalletConnectSessionTopicRetired(window.localStorage, pendingRequest.topic, selected.id) || !kit.getActiveSessions()[pendingRequest.topic]) {
        throw new Error('This app connection has ended. Reconnect it before approving another request.')
      }
      const chain = requestChain(pendingRequest.params.chainId)
      const authorized = sessionAddresses(kit, pendingRequest.topic, chain)
      if (!authorized.includes(selected.evmAddress.toLowerCase())) throw new Error('This wallet address is not approved for the app’s requested network.')
      let result: string
      const vault = await import('./lib/walletVault')
      if (method === 'personal_sign') {
        if (personalMessage === undefined) throw new Error('The message request names a different wallet address or contains invalid data.')
        result = await vault.signNativeEvmMessage(selected, walletConnectMessageBytes(personalMessage))
      } else if (method === 'eth_signTypedData_v4') {
        if (params.length !== 2 || typeof params[0] !== 'string' || params[0].toLowerCase() !== selected.evmAddress.toLowerCase()) throw new Error('The typed-data request names a different wallet address.')
        const typed = readTypedData(params[1], chain)
        result = await vault.signNativeEvmTypedData(selected, undefined, typed.domain, typed.types, typed.value)
      } else if (method === 'eth_sendTransaction') {
        const review = transactionReview
        if (!review || review.network !== walletConnectNetwork(chain)) throw new Error(transactionPreparationError || 'Wait for the transaction review to finish.')
        pruneWalletConnectTransactionJournal(window.localStorage, selected.id)
        const submission = await submitWalletConnectEvmTransaction({
          rpc, review, wallet: selected, topic: pendingRequest.topic, requestId: pendingRequest.id,
          storage: window.localStorage,
        })
        result = submission.transactionHash
        setStatus(submission.status === 'accepted'
          ? `Transaction submitted · ${submission.transactionHash}`
          : `The transaction’s network status is unclear. Check the transaction before trying again · ${submission.transactionHash}`)
      } else throw new Error('This wallet only approves reviewed message-signing requests from connected apps.')
      await kit.respondSessionRequest({ topic: pendingRequest.topic, response: { id: pendingRequest.id, jsonrpc: '2.0', result } })
      if (method !== 'eth_sendTransaction') setStatus('The reviewed message was signed and returned to the connected app.')
    }, reason => reason instanceof Error ? reason.message : 'Could not approve this app request.')
  }

  const rejectSigningRequest = async () => {
    if (!kit || !pendingRequest) return
    const item: PendingApproval = { kind: 'request', value: pendingRequest }
    await runApproval(item, async () => {
      await rejectRequest(kit, pendingRequest, 4001, 'User rejected the request.')
      setStatus('The app request was declined.')
    }, () => 'Could not decline the app request. It may have expired; wait a moment and try again.')
  }

  const disconnect = async (topic: string) => {
    if (!kit) return
    try {
      const { getSdkError } = await import('@walletconnect/utils')
      await kit.disconnectSession({ topic, reason: getSdkError('USER_DISCONNECTED') })
      retireWalletConnectSessionTopic(window.localStorage, topic, walletId)
      pruneWalletConnectTransactionJournal(window.localStorage, walletId)
      setSessions(current => { const next = { ...current }; delete next[topic]; return next })
    } catch { setError('Could not confirm that the app connection was closed safely. Check the connected app before retrying.') }
  }

  return <>
    <section className={`wc-dapp-access card-surface${dappAccessOpen ? ' wc-dapp-open' : ''}`} hidden={!visible} aria-labelledby="wc-dapp-title">
      <button type="button" className="wc-dapp-toggle" aria-expanded={dappAccessOpen} aria-controls="wc-dapp-content"
        onClick={() => setDappAccessOpen(open => !open)}>
        <span className="wc-dapp-heading-icon" aria-hidden="true"><Link2 size={18} /></span>
        <span className="wc-dapp-toggle-copy"><strong id="wc-dapp-title">Connect an app or website</strong><small>{connectionSummary}</small></span>
        <ChevronDown className={dappAccessOpen ? 'wc-dapp-chevron wc-dapp-chevron-open' : 'wc-dapp-chevron'} size={18} aria-hidden="true" />
      </button>
      <div id="wc-dapp-content" className="wc-dapp-content" hidden={!dappAccessOpen}>
      <p className="wc-dapp-intro">Pair securely, then review each request before approving it.</p>
      {!configuredProject ? <p className="wc-dapp-notice">App connections are not available in this release.</p> : <>
        <form className="wc-dapp-controls" autoComplete="off" onSubmit={event => { event.preventDefault(); void unlockAndEnable() }}>
          <label>Wallet<select name="walletconnect-evm-wallet" value={walletId} disabled={Object.keys(sessions).length > 0 || approvalQueue.length > 0} onChange={event => { setWalletId(event.target.value); setWalletUnlocked(false); setKit(undefined); setKitWalletId('') }}>
            <option value="">Choose an EVM wallet</option>{records.map(record => <option key={record.id} value={record.id}>PDAO Wallet · {record.evmAddress.slice(0, 6)}…{record.evmAddress.slice(-4)}</option>)}
          </select></label>
          {!walletUnlocked && <label>Wallet passphrase<input type="password" name="walletconnect-passphrase" value={passphrase} autoComplete="off" onChange={event => setPassphrase(event.target.value)} /></label>}
          <button type="submit" className="button-secondary" disabled={!selected || (!walletUnlocked && !passphrase)}>
            <LockKeyhole size={15} /> {kit && kitWalletId === walletId ? 'Unlock app connections' : 'Unlock and enable'}
          </button>
        </form>
        {kit && kitWalletId === walletId && <form className="wc-dapp-pair" onSubmit={event => { event.preventDefault(); void pair() }}>
          <label>App or website link<input value={pairingUri} maxLength={1024} autoComplete="off" spellCheck={false} placeholder="Paste the connection link from the app or website" onChange={event => setPairingUri(event.target.value)} /></label>
          <button type="submit" className="button-primary" disabled={!pairingUri.trim()}><Link2 size={15} /> Connect app</button>
        </form>}
        {Object.values(sessions).map(session => <article className="wc-dapp-session" key={session.topic}>
          <span><ShieldCheck size={17} /><b>{session.name}</b><small>{session.url || 'Website address not provided'} · {displayWalletKitNetworks(session.chains)}</small></span>
          <button type="button" className="button-secondary" onClick={() => void disconnect(session.topic)}><Unplug size={14} /> Disconnect</button>
        </article>)}
      </>}
      {status && <p className="wc-dapp-status" role="status">{status}</p>}
      {error && <p className="wc-dapp-error" role="alert">{error}</p>}
      </div>
    </section>

    {pendingProposal && <div className="wc-dapp-overlay" role="presentation"><section className="wc-dapp-dialog" role="dialog" aria-modal="true" aria-labelledby="wc-proposal-title">
      <button className="wc-dapp-close" type="button" aria-label="Close connection request" disabled={Boolean(processingApprovalKey)} onClick={() => void rejectProposal()}><X size={17} /></button>
      <span className="wc-dapp-dialog-icon"><Link2 size={20} /></span><h2 id="wc-proposal-title">Review app connection</h2>
      <p><b>{pendingProposal.params.proposer.metadata.name || 'Web3 app'}</b><br />{safeOrigin(pendingProposal.params.proposer.metadata.url) ? <a href={safeOrigin(pendingProposal.params.proposer.metadata.url)} target="_blank" rel="noopener noreferrer">{safeOrigin(pendingProposal.params.proposer.metadata.url)}</a> : 'Website address not provided'}</p>
      <p>This connection can read the selected address and request signatures or transactions. Every request is reviewed separately and needs your approval.</p>
      <div className="wc-dapp-permissions">
        <b>Required access</b>
        <span>Networks: {displayWalletKitNetworks(Object.values(pendingProposal.params.requiredNamespaces).flatMap(scope => scope.chains ?? []))}</span>
        <span>Actions: {displayWalletKitActions(Object.values(pendingProposal.params.requiredNamespaces).flatMap(scope => scope.methods ?? []))}</span>
        {listPdaoWalletKitOptionalScopes(pendingProposal).length > 0 && <>
          <b>Optional access (off unless selected)</b>
          {listPdaoWalletKitOptionalScopes(pendingProposal).map(scope => <label className="wc-dapp-optional" key={scope.key}>
            <input type="checkbox" disabled={!scope.supported} checked={selectedOptionalScopes.includes(scope.key)} onChange={event => setSelectedOptionalScopes(current => event.target.checked ? [...current, scope.key] : current.filter(key => key !== scope.key))} />
            <span>{displayWalletKitNetworks(scope.chains)} · {displayWalletKitActions(scope.methods)}{!scope.supported ? ' · Unavailable on this wallet' : ''}</span>
          </label>)}
        </>}
      </div>
      <div className="wc-dapp-dialog-actions"><button type="button" className="button-secondary" disabled={Boolean(processingApprovalKey)} onClick={() => void rejectProposal()}>Decline</button><button type="button" className="button-primary" disabled={Boolean(processingApprovalKey) || !selected} onClick={() => void approveProposal()}><Check size={15} /> Approve connection</button></div>
      {error && <p className="wc-dapp-error" role="alert">{error}</p>}
    </section></div>}

    {pendingRequest && <div className="wc-dapp-overlay" role="presentation"><section className="wc-dapp-dialog" role="dialog" aria-modal="true" aria-labelledby="wc-request-title">
      <button className="wc-dapp-close" type="button" aria-label="Close signing request" disabled={Boolean(processingApprovalKey)} onClick={() => void rejectSigningRequest()}><X size={17} /></button>
      <span className="wc-dapp-dialog-icon"><ShieldCheck size={20} /></span><h2 id="wc-request-title">Review app request</h2>
      <p><b>{sessions[pendingRequest.topic]?.name ?? 'Connected app'}</b><br /><span>{sessions[pendingRequest.topic]?.url ?? 'Website address not provided'}</span></p>
      <p>Network: {displayRequestChain(pendingRequest.params.chainId)}<br />Wallet: <bdi>{selectedAddress}</bdi></p>
      {!walletUnlocked && <form className="wc-dapp-modal-unlock" autoComplete="off" onSubmit={event => { event.preventDefault(); void unlockAndEnable() }}><label>Unlock this wallet to review the request<input type="password" name="walletconnect-passphrase" value={passphrase} autoComplete="off" onChange={event => setPassphrase(event.target.value)} /></label><button type="submit" className="button-secondary" disabled={!passphrase}><LockKeyhole size={15} /> Unlock wallet</button></form>}
      {pendingMethod === 'personal_sign' && <pre className="wc-dapp-message">{personalMessage === undefined ? 'The request names a different wallet address or contains invalid data.' : previewWalletConnectMessage(personalMessage)}</pre>}
      {pendingMethod === 'eth_signTypedData_v4' && <pre className="wc-dapp-message">{typedData.preview}</pre>}
      {pendingMethod === 'eth_sendTransaction' && transactionReview && transactionSummary && <div className="wc-dapp-transaction-review">
        <b>Transaction review</b>
        <span>{transactionReview.to ? 'Recipient' : 'Contract creation'}: <bdi>{transactionReview.to ?? 'New contract'}</bdi></span>
        <span>Amount: {transactionSummary.nativeValue} {transactionSummary.nativeSymbol}</span>
        <span>Network fee up to: {transactionSummary.maximumNetworkFee} {transactionSummary.nativeSymbol}</span>
        <strong>Total that may leave this wallet: {transactionSummary.maximumDebit} {transactionSummary.nativeSymbol}</strong>
        {transactionSummary.dataBytes > 0 && <p>This app also asks to run a contract action. Check its details if you do not recognize the app or action.</p>}
        <details><summary>Transaction details</summary>
          <span>Network: {displayRequestChain(pendingRequest.params.chainId)}</span>
          <span>Gas limit: {transactionSummary.gasLimit}</span>
          <span>Maximum gas price: {transactionSummary.maxFeePerGasGwei} Gwei</span>
          {transactionSummary.accessListEntries > 0 && <span>Access-list entries: {transactionSummary.accessListEntries}</span>}
          <span>Data size: {transactionSummary.dataBytes} bytes · action code {transactionSummary.selector}</span>
          <pre className="wc-dapp-message">{transactionReview.data}</pre>
        </details>
      </div>}
      {pendingMethod === 'eth_sendTransaction' && transactionPreparationError && <p className="wc-dapp-error" role="status">{transactionPreparationError}</p>}
      {!['personal_sign', 'eth_signTypedData_v4', 'eth_sendTransaction'].includes(pendingMethod) && <p className="wc-dapp-error">PDAO cannot approve this request method.</p>}
      <div className="wc-dapp-dialog-actions"><button type="button" className="button-secondary" disabled={Boolean(processingApprovalKey)} onClick={() => void rejectSigningRequest()}>Decline</button><button type="button" className="button-primary" onClick={() => void signRequest()} disabled={Boolean(processingApprovalKey) || !walletUnlocked || (pendingMethod === 'personal_sign' && !personalMessageValid) || (pendingMethod === 'eth_signTypedData_v4' && !typedData.valid) || (pendingMethod === 'eth_sendTransaction' && !transactionReview) || !['personal_sign', 'eth_signTypedData_v4', 'eth_sendTransaction'].includes(pendingMethod)}><Check size={15} /> {pendingMethod === 'eth_sendTransaction' ? 'Approve and send' : 'Approve signature'}</button></div>
      {error && <p className="wc-dapp-error" role="alert">{error}</p>}
    </section></div>}
  </>
}

function readOnlyRequestResult(client: WalletKitClient, event: SessionRequest, method: string) {
  const chain = requestChain(event.params.chainId)
  const addresses = sessionAddresses(client, event.topic, chain)
  if (method === 'eth_chainId') return `0x${Number(chain.slice('eip155:'.length)).toString(16)}`
  return addresses
}

function sessionAddresses(client: WalletKitClient, topic: string, chain: string) {
  const session = client.getActiveSessions()[topic]
  const namespaces = session?.namespaces.eip155
  return (namespaces?.accounts ?? []).filter(account => account.startsWith(`${chain}:`)).map(account => account.slice(chain.length + 1).toLowerCase())
}

async function rejectRequest(client: WalletKitClient, event: SessionRequest, code: number, message: string) {
  await client.respondSessionRequest({ topic: event.topic, response: { id: event.id, jsonrpc: '2.0', error: { code, message } } })
}

function personalMessageValue(params: unknown[], address: string) {
  if (params.length !== 2 || typeof params[0] !== 'string' || typeof params[1] !== 'string') return undefined
  const message = params[1].toLowerCase() === address.toLowerCase() ? params[0]
    : params[0].toLowerCase() === address.toLowerCase() ? params[1] : undefined
  return message
}

function safeOrigin(value: string | undefined) {
  try {
    const url = new URL(value ?? '')
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.origin : undefined
  } catch { return undefined }
}
