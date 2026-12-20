import { useEffect, useMemo, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { Check, ChevronDown, Link2, LockKeyhole, ShieldCheck, Unplug, X } from 'lucide-react'
import { reviewWalletConnectTypedData, signReviewedWalletConnectTypedData } from './lib/walletConnectTypedData'
import bs58 from 'bs58'
import { PublicKey } from '@solana/web3.js'
import type { WalletKitTypes } from '@reown/walletkit'
import type { WalletRecord } from './lib/walletVault'
import { walletConnectApprovalKey, resolveWalletConnectApproval, type PendingWalletConnectApproval } from './lib/walletConnectApprovalQueue'
import { previewWalletConnectMessage, walletConnectMessageBytes } from './lib/walletConnectMessage'
import { buildPdaoWalletKitNamespaces, listPdaoWalletKitOptionalScopes, walletKitRequestDetails } from './lib/walletConnectWalletKit'
import { displayWalletKitActions, displayWalletKitNetworks } from './lib/walletConnectPermissionCopy'
import { createAlchemyFirstNativeRpc, SOLANA_MAINNET_GENESIS_HASH } from './lib/nativeSend'
import { inspectSolanaDappTransaction, refreshSolanaDappTransactionReview, resolveSolanaDappTokenTransfers, simulateSolanaDappTransaction, solanaDappLookupTableAddresses, type SolanaDappTransactionReview } from './platform/solanaDappTransaction'
import {
  assertWalletConnectSolanaRequestActive, parseWalletConnectSolanaMessage, parseWalletConnectSolanaSendRequest, parseWalletConnectSolanaTransaction,
  previewWalletConnectSolanaMessage, retireWalletConnectSolanaSession, submitWalletConnectSolanaTransaction,
  verifyWalletConnectSolanaSignedTransaction, walletConnectSolanaLockName, walletConnectSolanaReviewKey,
} from './lib/walletConnectSolana'
import {
  assertWalletConnectEvmRequestActive, enrichWalletConnectEvmReview, isWalletConnectSessionTopicRetired, parseWalletConnectEvmRequest, prepareWalletConnectEvmReview, pruneWalletConnectTransactionJournal,
  retireWalletConnectSessionTopic, submitWalletConnectEvmTransaction,
  walletConnectEvmReviewMatchesRequest, walletConnectNetwork, type WalletConnectEvmReview,
} from './lib/walletConnectTransaction'
import { WalletConnectEvmReviewDetails } from './WalletConnectEvmReview'
import { reviewDappMessage, signReviewedEvmMessage, signReviewedSolanaMessage } from './lib/dappMessageReview'
import { assertWalletConnectProposalActive, assertWalletConnectRequestIdentity, reviewWalletConnectPeer, reviewWalletConnectProposal, reviewWalletConnectRequestIdentity } from './lib/walletConnectRequestIdentity'
import './WalletConnectDappAccess.css'

type WalletKitClient = Awaited<ReturnType<typeof import('./lib/walletConnectWalletKitClient').createPdaoWalletKitClient>>
type SessionProposal = WalletKitTypes.SessionProposal
type SessionRequest = WalletKitTypes.SessionRequest
type SessionDelete = WalletKitTypes.SessionDelete
type PendingApproval = PendingWalletConnectApproval

const clients = new Map<string, Promise<WalletKitClient>>()
const SOLANA_MAINNET_CHAIN = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'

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

function solanaRequestChain(value: unknown) {
  if (value !== SOLANA_MAINNET_CHAIN) throw new Error('This wallet only supports Solana Mainnet for connected apps.')
  return value
}

function displayRequestChain(value: unknown) {
  if (value === SOLANA_MAINNET_CHAIN) return 'Solana Mainnet'
  try {
    const network = walletConnectNetwork(requestChain(value))
    return { ethereum: 'Ethereum', base: 'Base', arbitrum: 'Arbitrum', robinhood: 'Robinhood', arc: 'Arc' }[network]
  } catch { return 'Unsupported network' }
}


export function WalletConnectDappAccess({ visible, projectId, initialUri, onToast }: {
  visible: boolean
  projectId?: string
  initialUri?: string
  onToast?: (message: string) => void
}) {
  const { getAccessTokenSilently } = useAuth0()
  const rpc = useMemo(() => createAlchemyFirstNativeRpc(getAccessTokenSilently), [getAccessTokenSilently])
  const solanaConnection = useMemo(() => rpc.solanaConnection(), [rpc])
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
  const [solanaTransactionReview, setSolanaTransactionReview] = useState<SolanaDappTransactionReview>()
  const [solanaReviewBinding, setSolanaReviewBinding] = useState('')
  const [solanaReviewError, setSolanaReviewError] = useState('')
  const [solanaReviewLoading, setSolanaReviewLoading] = useState(false)
  const [acknowledgedSolanaRisk, setAcknowledgedSolanaRisk] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [sessions, setSessions] = useState<Record<string, { topic: string; name: string; url: string; chains: string[] }>>({})
  const selected = records.find(record => record.id === walletId)
  const selectedAddress = selected?.evmAddress ?? ''
  const selectedSolanaAddress = selected?.solanaAddress ?? ''
  const configuredProject = typeof projectId === 'string' && /^[a-f0-9]{32}$/i.test(projectId) ? projectId : ''
  const approval = approvalQueue[0]
  const pendingRequest = approval?.kind === 'request' ? approval.value : undefined
  const pendingProposal = approval?.kind === 'proposal' ? approval.value : undefined
  const pendingMethod = pendingRequest?.params?.request?.method ?? ''
  const pendingParams = pendingRequest?.params?.request?.params
  const requestIdentity = useMemo(() => {
    const session = pendingRequest && kit?.getActiveSessions()[pendingRequest.topic]
    if (!pendingRequest || !session) return undefined
    return reviewWalletConnectRequestIdentity(pendingRequest, session,
      pendingMethod.startsWith('solana_') ? selectedSolanaAddress : selectedAddress)
  }, [pendingRequest, pendingMethod, kit, sessions, selectedSolanaAddress, selectedAddress])
  const proposalIdentity = useMemo(() => pendingProposal
    ? reviewWalletConnectProposal(pendingProposal.params, pendingProposal.verifyContext) : undefined, [pendingProposal])
  const typedData = useMemo(() => {
    if (pendingMethod !== 'eth_signTypedData_v4' || !Array.isArray(pendingParams)) return { preview: '', valid: false }
    try {
      const review = reviewWalletConnectTypedData(pendingParams[1], requestChain(pendingRequest?.params?.chainId))
      return { review, preview: review.preview, valid: true }
    }
    catch { return { preview: 'The typed-data request is invalid and cannot be approved.', valid: false } }
  }, [pendingMethod, pendingParams, pendingRequest?.params?.chainId])
  const personalMessage = useMemo(() => {
    if (pendingMethod !== 'personal_sign' || !Array.isArray(pendingParams)) return undefined
    return personalMessageValue(pendingParams, selectedAddress)
  }, [pendingMethod, pendingParams, selectedAddress])
  const personalReview = useMemo(() => {
    if (personalMessage === undefined) return undefined
    try { return reviewDappMessage(walletConnectMessageBytes(personalMessage)) } catch { return undefined }
  }, [personalMessage])
  const personalMessageValid = Boolean(personalReview)
  const solanaMessageRequest = useMemo(() => {
    if (pendingMethod !== 'solana_signMessage' || !selectedSolanaAddress) return undefined
    try {
      const parsed = parseWalletConnectSolanaMessage(pendingParams, selectedSolanaAddress)
      return { ...parsed, review: reviewDappMessage(parsed.message), preview: previewWalletConnectSolanaMessage(parsed.message) }
    } catch (reason) {
      return { error: reason instanceof Error ? reason.message : 'The app supplied an invalid Solana message.' }
    }
  }, [pendingMethod, pendingParams, selectedSolanaAddress])
  const transactionReviewMatchesRequest = useMemo(() => {
    if (!transactionReview || !pendingRequest || !selected?.evmAddress) return false
    try {
      const chain = requestChain(pendingRequest.params.chainId)
      const request = parseWalletConnectEvmRequest(pendingRequest.params.request, selected.evmAddress, chain)
      return walletConnectEvmReviewMatchesRequest(transactionReview, walletConnectNetwork(chain), request)
    } catch { return false }
  }, [transactionReview, pendingRequest, selected?.evmAddress])
  const solanaNeedsAcknowledgement = Boolean(solanaTransactionReview?.instructions.some(instruction => instruction.requiresAttention))
  const supportedSigningMethod = ['personal_sign', 'eth_signTypedData_v4', 'eth_sendTransaction', 'solana_signMessage', 'solana_signTransaction', 'solana_signAndSendTransaction'].includes(pendingMethod)
  const currentSolanaReviewBinding = useMemo(() => {
    if (!pendingRequest || !selectedSolanaAddress || !['solana_signTransaction', 'solana_signAndSendTransaction'].includes(pendingMethod)) return ''
    try {
      return walletConnectSolanaReviewKey({
        topic: pendingRequest.topic, requestId: pendingRequest.id,
        chain: String(pendingRequest.params.chainId), method: pendingMethod,
        account: selectedSolanaAddress, params: pendingRequest.params.request.params,
      })
    } catch { return '' }
  }, [pendingMethod, pendingRequest, selectedSolanaAddress])
  const solanaReviewMatchesRequest = Boolean(currentSolanaReviewBinding && solanaReviewBinding === currentSolanaReviewBinding)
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
        const usable = rows.filter(row => Boolean(row.evmAddress || row.solanaAddress))
        setRecords(usable)
        setWalletId(current => current || usable.find(row => row.evmAddress)?.id || usable[0]?.id || '')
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
        const prepared = await prepareWalletConnectEvmReview(rpc, network, request)
        const review = await enrichWalletConnectEvmReview(rpc, prepared)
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
    if (!['solana_signTransaction', 'solana_signAndSendTransaction'].includes(pendingMethod) || !pendingRequest || !selectedSolanaAddress) {
      setSolanaTransactionReview(undefined)
      setSolanaReviewBinding('')
      setSolanaReviewError('')
      setSolanaReviewLoading(false)
      setAcknowledgedSolanaRisk(false)
      return
    }
    let active = true
    setSolanaTransactionReview(undefined)
    setSolanaReviewBinding('')
    setSolanaReviewError('')
    setSolanaReviewLoading(true)
    setAcknowledgedSolanaRisk(false)
    void (async () => {
      try {
        solanaRequestChain(pendingRequest.params.chainId)
        const transaction = pendingMethod === 'solana_signAndSendTransaction'
          ? parseWalletConnectSolanaSendRequest(pendingRequest.params.request.params, selectedSolanaAddress).transaction
          : parseWalletConnectSolanaTransaction(pendingRequest.params.request.params, selectedSolanaAddress)
        const genesisHash = await solanaConnection.getGenesisHash()
        if (genesisHash !== SOLANA_MAINNET_GENESIS_HASH) throw new Error('PDAO is not connected to Solana Mainnet.')
        const lookupAddresses = solanaDappLookupTableAddresses(transaction)
        const lookupTables = await Promise.all(lookupAddresses.map(async address => {
          const { value } = await solanaConnection.getAddressLookupTable(new PublicKey(address), { commitment: 'confirmed' })
          if (!value || value.key.toBase58() !== address) throw new Error('A transaction address table is unavailable. Ask the app for a fresh transaction.')
          return value
        }))
        const decoded = inspectSolanaDappTransaction(transaction, selectedSolanaAddress, lookupTables)
        const review = await resolveSolanaDappTokenTransfers(decoded, solanaConnection)
        if (active) {
          setSolanaTransactionReview(review)
          setSolanaReviewBinding(walletConnectSolanaReviewKey({
            topic: pendingRequest.topic, requestId: pendingRequest.id,
            chain: String(pendingRequest.params.chainId), method: pendingMethod,
            account: selectedSolanaAddress, params: pendingRequest.params.request.params,
          }))
        }
      } catch (reason) {
        if (active) setSolanaReviewError(reason instanceof Error ? reason.message : 'The Solana transaction could not be reviewed safely.')
      } finally { if (active) setSolanaReviewLoading(false) }
    })()
    return () => { active = false }
  }, [pendingMethod, pendingRequest?.topic, pendingRequest?.id, pendingRequest?.params.chainId, pendingRequest?.params.request, selectedSolanaAddress, solanaConnection])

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
        retireWalletConnectSolanaSession(window.localStorage, walletId, event.topic)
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
      const peer = reviewWalletConnectPeer(kit.getActiveSessions()[event.topic].peer, event.verifyContext)
      if (peer.blocked) {
        await rejectRequest(kit, event, 4100, peer.status)
        if (active) setError(peer.status)
        return
      }
      let method: string
      try { method = walletKitRequestDetails(event.params.request).method }
      catch (reason) {
        await rejectRequest(kit, event, -32602, reason instanceof Error ? reason.message : 'This wallet request is invalid.')
        return
      }
      if (['eth_accounts', 'eth_requestAccounts', 'eth_chainId', 'solana_getAccounts', 'solana_requestAccounts'].includes(method)) {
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
      if (!selected || !configuredProject) throw new Error('Choose a wallet. App connections are unavailable in this version.')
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
      if (!kit || kitWalletId !== walletId) throw new Error('Unlock the selected wallet before connecting an app.')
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
      const { isWalletSessionUnlocked } = await import('./lib/walletVault')
      if (!isWalletSessionUnlocked(selected.id)) throw new Error('Unlock this wallet again before approving the app connection.')
      if (!proposalIdentity) throw new Error('Review this app connection before approving.')
      assertWalletConnectProposalActive(proposalIdentity, kit.getPendingSessionProposals()[pendingProposal.id], pendingProposal.verifyContext)
      const namespaces = buildPdaoWalletKitNamespaces(pendingProposal.params, {
        evmAddress: selectedAddress || undefined,
        solanaAddress: selectedSolanaAddress || undefined,
      }, selectedOptionalScopes)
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
      if (!requestIdentity) throw new Error('Review the current app request before approving.')
      const assertIdentityLive = () => assertWalletConnectRequestIdentity(requestIdentity, {
        session: isWalletConnectSessionTopicRetired(window.localStorage, requestIdentity.topic, selected.id) ? undefined : kit.getActiveSessions()[requestIdentity.topic],
        request: kit.getPendingSessionRequests().find(request => request.topic === requestIdentity.topic && request.id === requestIdentity.id),
      })
      assertIdentityLive()
      if (isWalletConnectSessionTopicRetired(window.localStorage, pendingRequest.topic, selected.id) || !kit.getActiveSessions()[pendingRequest.topic]) {
        throw new Error('This app connection has ended. Reconnect it before approving another request.')
      }
      const solanaMethod = method.startsWith('solana_')
      const chain = solanaMethod ? solanaRequestChain(pendingRequest.params.chainId) : requestChain(pendingRequest.params.chainId)
      if (solanaMethod) {
        if (!selected.solanaAddress || !sessionAllowsMethod(kit, pendingRequest.topic, chain, method) ||
            !sessionSolanaAddresses(kit, pendingRequest.topic, chain).includes(selected.solanaAddress)) {
          throw new Error('This Solana account is not approved for the app’s requested network and action.')
        }
      } else if (!selected.evmAddress || !sessionAllowsMethod(kit, pendingRequest.topic, chain, method) ||
          !sessionAddresses(kit, pendingRequest.topic, chain).includes(selected.evmAddress.toLowerCase())) {
        throw new Error('This wallet address is not approved for the app’s requested network and action.')
      }
      let result: unknown
      const vault = await import('./lib/walletVault')
      assertIdentityLive()
      if (method === 'solana_signMessage') {
        if (!selected.solanaAddress || !recordValue(params)) throw new Error('The Solana message request is invalid.')
        if (!solanaMessageRequest || !('review' in solanaMessageRequest)) throw new Error('Review this Solana message before approving.')
        const signature = await signReviewedSolanaMessage(solanaMessageRequest.review, selected.solanaAddress, assertIdentityLive,
          bytes => vault.signSolanaMessage(selected, undefined, bytes, selected.solanaAddress!))
        try { result = { signature: bs58.encode(signature) } }
        finally { signature.fill(0) }
        setStatus('The Solana message was signed and returned. PDAO did not submit a transaction.')
      } else if (method === 'solana_signTransaction' || method === 'solana_signAndSendTransaction') {
        if (!selected.solanaAddress || !recordValue(params) || !solanaTransactionReview || !solanaReviewMatchesRequest) {
          throw new Error(solanaReviewError || 'Wait for this transaction’s review to finish.')
        }
        const sendRequest = method === 'solana_signAndSendTransaction'
          ? parseWalletConnectSolanaSendRequest(params, selected.solanaAddress)
          : undefined
        const transaction = sendRequest?.transaction ?? parseWalletConnectSolanaTransaction(params, selected.solanaAddress)
        solanaRequestChain(pendingRequest.params.chainId)
        if (!solanaTransactionReview.requiredSigners.includes(selected.solanaAddress)) throw new Error('The selected wallet is not a required signer for this transaction.')
        if (solanaTransactionReview.instructions.some(instruction => instruction.requiresAttention) && !acknowledgedSolanaRisk) {
          throw new Error('Review the unfamiliar instruction details before approving this transaction.')
        }
        const topic = pendingRequest.topic, requestId = pendingRequest.id
        const assertRequestLive = () => {
          assertIdentityLive()
          assertWalletConnectSolanaRequestActive(solanaReviewBinding, selected.solanaAddress!, {
            session: kit.getActiveSessions()[topic],
            request: kit.getPendingSessionRequests().find(request => request.topic === topic && request.id === requestId),
          })
        }
        assertRequestLive()
        const refreshed = await refreshSolanaDappTransactionReview(solanaTransactionReview, transaction, selected.solanaAddress, solanaConnection)
        if (refreshed.detailsChanged) {
          setSolanaTransactionReview(refreshed.review)
          setAcknowledgedSolanaRisk(false)
          throw new Error('A Solana token account changed while this request was open. Review the updated recipient details before signing.')
        }
        const minContextSlot = Math.max(
          sendRequest?.sendOptions.minContextSlot ?? 0,
          refreshed.review.tokenAccountsContextSlot ?? 0,
        ) || undefined
        if (await solanaConnection.getGenesisHash() !== SOLANA_MAINNET_GENESIS_HASH) throw new Error('PDAO is not connected to Solana Mainnet.')
        await simulateSolanaDappTransaction(transaction, solanaConnection, { minContextSlot })
        assertRequestLive()
        const prepareAndSign = () => {
          assertRequestLive()
          return vault.signPreparedSolanaTransaction(selected, undefined, {
            transactionBase64: transaction,
            version: solanaTransactionReview.version === 0 ? 'v0' : 'legacy',
            requiredSigners: solanaTransactionReview.requiredSigners,
          }, selected.solanaAddress!)
        }
        if (method === 'solana_signTransaction') {
          const signedTransaction = await prepareAndSign()
          assertRequestLive()
          const signature = verifyWalletConnectSolanaSignedTransaction(transaction, signedTransaction, selected.solanaAddress)
          result = { signature, transaction: signedTransaction }
          setStatus('The reviewed transaction was signed and returned to the app. It has not been sent.')
        } else {
          if (!navigator.locks?.request) throw new Error('This browser cannot safely prevent duplicate transaction approvals. Open PDAO Wallet in a supported browser and try again.')
          const lockName = walletConnectSolanaLockName(selected.id)
          const submission = await navigator.locks.request(lockName, { mode: 'exclusive', ifAvailable: true }, async lock => {
            if (!lock) throw new Error('Another Solana transaction from this wallet is still being processed. Check its status before trying again.')
            return submitWalletConnectSolanaTransaction({
              connection: solanaConnection, storage: window.localStorage, walletScope: selected.id,
              topic: pendingRequest.topic, requestId: pendingRequest.id, chain, account: selected.solanaAddress!,
              transaction, sendOptions: sendRequest!.sendOptions, reviewedContextSlot: minContextSlot, prepareAndSign,
              beforeBroadcast: async signedTransaction => {
                assertRequestLive()
                if (await solanaConnection.getGenesisHash() !== SOLANA_MAINNET_GENESIS_HASH) throw new Error('PDAO is not connected to Solana Mainnet.')
                await simulateSolanaDappTransaction(signedTransaction, solanaConnection, {
                  sigVerify: true, minContextSlot,
                })
                assertRequestLive()
              },
              isRetired: () => isWalletConnectSessionTopicRetired(window.localStorage, pendingRequest.topic, selected.id) || !kit.getActiveSessions()[pendingRequest.topic],
            })
          })
          result = { signature: submission.signature }
          setStatus(submission.status === 'accepted'
            ? `Transaction submitted · ${submission.signature}`
            : submission.status === 'failed'
              ? `The network reported that this transaction failed. Return to the app and request a fresh transaction · ${submission.signature}`
              : `The transaction’s network status is unclear. Check this signature before trying again · ${submission.signature}`)
        }
      } else if (method === 'personal_sign') {
        if (!Array.isArray(params)) throw new Error('The message request is invalid.')
        if (personalMessage === undefined) throw new Error('The message request names a different wallet address or contains invalid data.')
        if (!personalReview) throw new Error('Review this message before approving.')
        result = await signReviewedEvmMessage(personalReview, selected.evmAddress!, assertIdentityLive,
          bytes => vault.signNativeEvmMessage(selected, bytes))
      } else if (method === 'eth_signTypedData_v4') {
        if (!Array.isArray(params) || !selected.evmAddress) throw new Error('The typed-data request is invalid.')
        if (params.length !== 2 || typeof params[0] !== 'string' || params[0].toLowerCase() !== selected.evmAddress.toLowerCase()) throw new Error('The typed-data request names a different wallet address.')
        const reviewed = typedData.review
        if (!reviewed) throw new Error('Review this signature request before approving.')
        const topic = pendingRequest.topic, requestId = pendingRequest.id
        result = await signReviewedWalletConnectTypedData(reviewed, selected.evmAddress, () => {
          assertIdentityLive()
          return {
            session: isWalletConnectSessionTopicRetired(window.localStorage, topic, selected.id) ? undefined : kit.getActiveSessions()[topic],
            request: kit.getPendingSessionRequests().find(request => request.topic === topic && request.id === requestId),
          }
        }, typed => vault.signNativeEvmTypedData(selected, undefined, typed.domain, typed.types, typed.value))
      } else if (method === 'eth_sendTransaction') {
        if (!selected.evmAddress) throw new Error('Choose an EVM wallet for this transaction.')
        const review = transactionReview
        if (!review || !transactionReviewMatchesRequest) throw new Error(transactionPreparationError || 'Wait for the transaction review to finish.')
        const topic = pendingRequest.topic, requestId = pendingRequest.id
        const assertRequestLive = () => {
          assertIdentityLive()
          assertWalletConnectEvmRequestActive(review, {
            session: kit.getActiveSessions()[topic],
            request: kit.getPendingSessionRequests().find(request => request.topic === topic && request.id === requestId),
          })
        }
        assertRequestLive()
        pruneWalletConnectTransactionJournal(window.localStorage, selected.id)
        const submission = await submitWalletConnectEvmTransaction({
          rpc, review, wallet: selected, topic, requestId, assertRequestLive,
          storage: window.localStorage,
        })
        result = submission.transactionHash
        setStatus(submission.status === 'accepted'
          ? `Transaction submitted · ${submission.transactionHash}`
          : `The transaction’s network status is unclear. Check the transaction before trying again · ${submission.transactionHash}`)
      } else throw new Error('This wallet cannot approve this request.')
      await kit.respondSessionRequest({ topic: pendingRequest.topic, response: { id: pendingRequest.id, jsonrpc: '2.0', result } })
      if (method === 'personal_sign' || method === 'eth_signTypedData_v4') setStatus('The reviewed message was signed and returned to the connected app.')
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
      retireWalletConnectSolanaSession(window.localStorage, walletId, topic)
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
          <label>Wallet<select name="walletconnect-wallet" value={walletId} disabled={Object.keys(sessions).length > 0 || approvalQueue.length > 0} onChange={event => { setWalletId(event.target.value); setWalletUnlocked(false); setKit(undefined); setKitWalletId('') }}>
            <option value="">Choose a wallet</option>{records.map(record => <option key={record.id} value={record.id}>PDAO Wallet · {record.evmAddress ? `EVM ${record.evmAddress.slice(0, 6)}…${record.evmAddress.slice(-4)}` : `Solana ${record.solanaAddress.slice(0, 6)}…${record.solanaAddress.slice(-4)}`}</option>)}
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
      {proposalIdentity && <p className={proposalIdentity.peer.blocked ? 'wc-dapp-error' : 'wc-dapp-notice'} role="status">{proposalIdentity.peer.status}</p>}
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
      <div className="wc-dapp-dialog-actions"><button type="button" className="button-secondary" disabled={Boolean(processingApprovalKey)} onClick={() => void rejectProposal()}>Decline</button><button type="button" className="button-primary" disabled={Boolean(processingApprovalKey) || !selected || !proposalIdentity || proposalIdentity.peer.blocked} onClick={() => void approveProposal()}><Check size={15} /> Approve connection</button></div>
      {error && <p className="wc-dapp-error" role="alert">{error}</p>}
    </section></div>}

    {pendingRequest && <div className="wc-dapp-overlay" role="presentation"><section className="wc-dapp-dialog" role="dialog" aria-modal="true" aria-labelledby="wc-request-title">
      <button className="wc-dapp-close" type="button" aria-label="Close signing request" disabled={Boolean(processingApprovalKey)} onClick={() => void rejectSigningRequest()}><X size={17} /></button>
      <span className="wc-dapp-dialog-icon"><ShieldCheck size={20} /></span><h2 id="wc-request-title">Review app request</h2>
      <p><b>{requestIdentity?.peer.name || 'Connected app'}</b><br /><bdi>{requestIdentity?.peer.origin || 'Website address not provided'}</bdi></p>
      {requestIdentity && <p className={requestIdentity.peer.blocked ? 'wc-dapp-error' : 'wc-dapp-notice'} role="status">{requestIdentity.peer.status}</p>}
      <p>Network: {displayRequestChain(pendingRequest.params.chainId)}<br />Wallet: <bdi>{pendingMethod.startsWith('solana_') ? selectedSolanaAddress : selectedAddress}</bdi></p>
      {!walletUnlocked && <form className="wc-dapp-modal-unlock" autoComplete="off" onSubmit={event => { event.preventDefault(); void unlockAndEnable() }}><label>Unlock this wallet to review the request<input type="password" name="walletconnect-passphrase" value={passphrase} autoComplete="off" onChange={event => setPassphrase(event.target.value)} /></label><button type="submit" className="button-secondary" disabled={!passphrase}><LockKeyhole size={15} /> Unlock wallet</button></form>}
      {pendingMethod === 'personal_sign' && <pre className="wc-dapp-message">{personalMessage === undefined ? 'The request names a different wallet address or contains invalid data.' : previewWalletConnectMessage(personalMessage)}</pre>}
      {pendingMethod === 'eth_signTypedData_v4' && <pre className="wc-dapp-message">{typedData.preview}</pre>}
      {pendingMethod === 'eth_sendTransaction' && transactionReview && transactionReviewMatchesRequest && <WalletConnectEvmReviewDetails review={transactionReview} networkLabel={displayRequestChain(pendingRequest.params.chainId)} />}
      {pendingMethod === 'eth_sendTransaction' && transactionPreparationError && <p className="wc-dapp-error" role="status">{transactionPreparationError}</p>}
      {!supportedSigningMethod && <p className="wc-dapp-error">PDAO cannot approve this request method.</p>}
      {pendingMethod === 'solana_signMessage' && <div className="wc-dapp-transaction-review">
        <b>Solana message</b>
        {solanaMessageRequest && 'preview' in solanaMessageRequest
          ? <><pre className="wc-dapp-message">{solanaMessageRequest.preview.text}</pre>{!solanaMessageRequest.preview.readable && <details><summary>Encoded message</summary><pre className="wc-dapp-message">{solanaMessageRequest.encodedMessage}</pre></details>}<span>Signing only · no transaction will be sent</span></>
          : <p className="wc-dapp-error">{solanaMessageRequest && 'error' in solanaMessageRequest ? solanaMessageRequest.error : 'The Solana message request is invalid.'}</p>}
      </div>}
      {['solana_signTransaction', 'solana_signAndSendTransaction'].includes(pendingMethod) && <div className="wc-dapp-transaction-review">
        <b>Review Solana transaction</b>
        {solanaReviewLoading && <span>Loading transaction details from Solana Mainnet…</span>}
        {solanaReviewError && <p className="wc-dapp-error" role="status">{solanaReviewError}</p>}
        {solanaTransactionReview && solanaReviewMatchesRequest && <>
          <span>Fee payer: <bdi>{solanaTransactionReview.feePayer}</bdi></span>
          <span>Instructions: {solanaTransactionReview.instructions.length} · transaction {solanaTransactionReview.version === 0 ? 'v0' : 'legacy'}</span>
          {solanaTransactionReview.instructions.map((instruction, index) => <details key={`${index}:${instruction.programId}`}>
            <summary>{instruction.summary}</summary>
            <span>{instruction.programName} · <bdi>{instruction.programId}</bdi></span>
            {instruction.accounts.map((account, accountIndex) => <span key={`${index}:${accountIndex}`}>Account {accountIndex + 1}: <bdi>{account}</bdi></span>)}
          </details>)}
          {solanaNeedsAcknowledgement && <label className="wc-dapp-optional"><input type="checkbox" checked={acknowledgedSolanaRisk} onChange={event => setAcknowledgedSolanaRisk(event.target.checked)} /><span>I reviewed the program and account details for this transaction.</span></label>}
          <span>{pendingMethod === 'solana_signAndSendTransaction'
            ? 'If you approve, PDAO checks the transaction, signs it with this wallet, and submits it to Solana Mainnet.'
            : 'PDAO checks the transaction, signs it with this wallet, and returns it to the app without submitting it.'}</span>
        </>}
      </div>}
      <div className="wc-dapp-dialog-actions"><button type="button" className="button-secondary" disabled={Boolean(processingApprovalKey)} onClick={() => void rejectSigningRequest()}>Decline</button><button type="button" className="button-primary" onClick={() => void signRequest()} disabled={Boolean(processingApprovalKey) || !walletUnlocked || !requestIdentity || requestIdentity.peer.blocked || (pendingMethod === 'personal_sign' && !personalMessageValid) || (pendingMethod === 'eth_signTypedData_v4' && !typedData.valid) || (pendingMethod === 'eth_sendTransaction' && !transactionReviewMatchesRequest) || (pendingMethod === 'solana_signMessage' && !(solanaMessageRequest && 'preview' in solanaMessageRequest)) || (['solana_signTransaction', 'solana_signAndSendTransaction'].includes(pendingMethod) && (!solanaTransactionReview || !solanaReviewMatchesRequest || solanaReviewLoading || (solanaNeedsAcknowledgement && !acknowledgedSolanaRisk))) || !supportedSigningMethod}><Check size={15} /> {pendingMethod === 'eth_sendTransaction' || pendingMethod === 'solana_signAndSendTransaction' ? 'Review and submit' : pendingMethod === 'solana_signTransaction' ? 'Approve and sign' : 'Approve signature'}</button></div>
      {error && <p className="wc-dapp-error" role="alert">{error}</p>}
    </section></div>}
  </>
}

function readOnlyRequestResult(client: WalletKitClient, event: SessionRequest, method: string) {
  if (method === 'solana_getAccounts' || method === 'solana_requestAccounts') {
    const chain = solanaRequestChain(event.params.chainId)
    if (!sessionAllowsMethod(client, event.topic, chain, method)) throw new Error('This Solana account request was not approved for the session.')
    return sessionSolanaAddresses(client, event.topic, chain).map(pubkey => ({ pubkey }))
  }
  const chain = requestChain(event.params.chainId)
  if (!sessionAllowsMethod(client, event.topic, chain, method)) throw new Error('This EVM account request was not approved for the session.')
  const addresses = sessionAddresses(client, event.topic, chain)
  if (method === 'eth_chainId') return `0x${Number(chain.slice('eip155:'.length)).toString(16)}`
  return addresses
}

function sessionAddresses(client: WalletKitClient, topic: string, chain: string) {
  const session = client.getActiveSessions()[topic]
  const namespaces = session?.namespaces.eip155
  return (namespaces?.accounts ?? []).filter(account => account.startsWith(`${chain}:`)).map(account => account.slice(chain.length + 1).toLowerCase())
}

function sessionSolanaAddresses(client: WalletKitClient, topic: string, chain: string) {
  const session = client.getActiveSessions()[topic]
  const namespace = session?.namespaces.solana
  return (namespace?.accounts ?? []).filter(account => account.startsWith(`${chain}:`))
    .map(account => account.slice(chain.length + 1)).filter(address => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address))
}

function sessionAllowsMethod(client: WalletKitClient, topic: string, chain: string, method: string) {
  const session = client.getActiveSessions()[topic]
  if (!session || !Number.isFinite(session.expiry) || session.expiry <= Date.now() / 1000) return false
  const namespace = chain.startsWith('solana:') ? session?.namespaces.solana : session?.namespaces.eip155
  return Boolean(namespace?.chains?.includes(chain) && namespace.methods.includes(method))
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
