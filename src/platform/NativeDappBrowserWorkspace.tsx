import { useEffect, useMemo, useRef, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { useAuth0 } from '@auth0/auth0-react'
import { formatUnits, verifyTypedData } from 'ethers'
import { PublicKey } from '@solana/web3.js'
import { ArrowUpRight, Globe2, LockKeyhole, X } from 'lucide-react'
import {
  createAlchemyFirstNativeRpc, nativeIntent, nativeMaximumDebitLabel, nativeAmountLabel,
  prepareNativeReview, reviewedEvmReference, reviewedEvmTransfer, sameNativeIntent, SOLANA_MAINNET_GENESIS_HASH, submitNativeTransfer,
  type NativeReview,
} from '../lib/nativeSend'
import {
  isWalletSessionUnlocked, listWallets, signNativeEvmMessage, signNativeEvmTransaction,
  signNativeEvmTypedData, signPreparedSolanaTransaction, signSolanaMessage, type PreparedSolanaTransaction, type WalletRecord,
} from '../lib/walletVault'
import { inspectSolanaDappTransaction, refreshSolanaDappTransactionReview, resolveSolanaDappTokenTransfers, simulateSolanaDappTransaction, solanaDappLookupTableAddresses, solanaDappReviewMatchesTransaction, type SolanaDappTransactionReview } from './solanaDappTransaction'
import { parseWalletConnectSolanaMessage, verifyWalletConnectSolanaSignedTransaction } from '../lib/walletConnectSolana'
import bs58 from 'bs58'
import { reviewDappMessage, signReviewedEvmMessage, signReviewedSolanaMessage } from '../lib/dappMessageReview'
import { inspectEvmDappCall } from './evmDappTransaction'
import { inspectEvmTypedDataRequest } from './evmTypedDataReview'
import { nativeDappBrowser, nativeDappEvmNetworks, nativeDappNetworkFromChainId, validDappBrowserUrl, type NativeDappRequest } from './nativeDappBrowser'
import '../DappApproval.css'

const networks = nativeDappEvmNetworks
const evmReadMethods = new Set([
  'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_feeHistory', 'eth_gasPrice',
  'eth_getBalance', 'eth_getBlockByHash', 'eth_getBlockByNumber', 'eth_getCode',
  'eth_getTransactionByHash', 'eth_getTransactionCount', 'eth_getTransactionReceipt',
  'eth_maxPriorityFeePerGas', 'net_version',
])

function displayAddress(value: string) { return `${value.slice(0, 9)}…${value.slice(-6)}` }
function bytesToBase64(value: Uint8Array) {
  let binary = ''
  for (const byte of value) binary += String.fromCharCode(byte)
  return btoa(binary)
}
function base64ToBytes(value: string) {
  const binary = atob(value)
  return Uint8Array.from(binary, character => character.charCodeAt(0))
}

function requestData(item: NativeDappRequest, index = 0): Record<string, unknown> | undefined {
  const value = item.params[index]
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function hexValue(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][\da-f]*)$/i.test(value) || value.length > 66) throw new Error('The requested amount is invalid.')
  return BigInt(value)
}
function isHexMessage(value: unknown): value is string { return typeof value === 'string' && /^0x(?:[\da-f]{2})*$/i.test(value) && value.length <= 32_770 }
function personalSignData(item: NativeDappRequest, expectedAddress: string) {
  const [first, second] = item.params
  const firstIsAccount = typeof first === 'string' && /^0x[\da-f]{40}$/i.test(first) && first.toLowerCase() === expectedAddress.toLowerCase()
  const secondIsAccount = typeof second === 'string' && /^0x[\da-f]{40}$/i.test(second) && second.toLowerCase() === expectedAddress.toLowerCase()
  if (firstIsAccount === secondIsAccount) return undefined
  const message = firstIsAccount ? second : first
  return isHexMessage(message) ? { message } : undefined
}
function isLiveRequest(id: string, ids: { current: Set<string> }) {
  if (!ids.current.has(id)) throw new Error('This website request expired. Open it again to continue.')
}

export function NativeDappBrowserWorkspace() {
  const { getAccessTokenSilently } = useAuth0()
  const isAndroid = Capacitor.getPlatform() === 'android'
  const [url, setUrl] = useState('https://')
  const [browserOpen, setBrowserOpen] = useState(false)
  const [queue, setQueue] = useState<NativeDappRequest[]>([])
  const [wallets, setWallets] = useState<WalletRecord[]>([])
  const [walletId, setWalletId] = useState('')
  const [solanaWalletId, setSolanaWalletId] = useState('')
  const [networkId, setNetworkId] = useState('0x1')
  const [passphrase, setPassphrase] = useState('')
  const [review, setReview] = useState<NativeReview | null>(null)
  const [acknowledgedEvmCall, setAcknowledgedEvmCall] = useState(false)
  const [solanaReview, setSolanaReview] = useState<SolanaDappTransactionReview | null>(null)
  const [solanaReviewLoading, setSolanaReviewLoading] = useState(false)
  const [solanaReviewAttempt, setSolanaReviewAttempt] = useState(0)
  const [acknowledgedUnknownProgram, setAcknowledgedUnknownProgram] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [listenersReady, setListenersReady] = useState(false)
  const [walletsLoaded, setWalletsLoaded] = useState(false)
  const pendingIds = useRef(new Set<string>())
  const readRequestHandler = useRef<(request: NativeDappRequest) => Promise<void>>(async () => {})
  const networkIdRef = useRef(networkId)
  networkIdRef.current = networkId
  const item = queue[0]
  const rpc = useMemo(() => createAlchemyFirstNativeRpc(getAccessTokenSilently), [getAccessTokenSilently])
  const solanaConnection = useMemo(() => rpc.solanaConnection(), [rpc])
  const evmWallets = useMemo(() => wallets.filter(wallet => wallet.evmAddress), [wallets])
  const solanaWallets = useMemo(() => wallets.filter(wallet => wallet.solanaAddress), [wallets])
  const selectedWallet = item?.method === 'eth_sendTransaction' && typeof requestData(item)?.from === 'string'
    ? evmWallets.find(wallet => wallet.evmAddress.toLowerCase() === String(requestData(item)?.from).toLowerCase())
    : evmWallets.find(wallet => wallet.id === walletId)
  const selectedSolanaWallet = solanaWallets.find(wallet => wallet.id === solanaWalletId)
  const requestedSolanaTransaction = item ? requestData(item)?.transaction : undefined
  const requestedSolanaAccount = item ? requestData(item)?.account : undefined
  const solanaReviewMatchesRequest = Boolean(solanaReview && typeof requestedSolanaTransaction === 'string' &&
    requestedSolanaAccount === selectedSolanaWallet?.solanaAddress && selectedSolanaWallet?.solanaAddress &&
    solanaDappReviewMatchesTransaction(solanaReview, requestedSolanaTransaction, selectedSolanaWallet.solanaAddress))
  const network = item?.method === 'eth_sendTransaction'
    ? nativeDappNetworkFromChainId(requestData(item)?.chainId) ?? networks.find(entry => entry.chainId === networkId)
    : item?.method === 'wallet_switchEthereumChain'
      ? nativeDappNetworkFromChainId(requestData(item)?.chainId)
      : networks.find(entry => entry.chainId === networkId)
  const signingWallet = item?.method.startsWith('pdao_solana_') ? selectedSolanaWallet : selectedWallet
  const isUnlocked = signingWallet ? isWalletSessionUnlocked(signingWallet.id) : false

  useEffect(() => {
    if (!isAndroid) return
    let active = true
    const handles: Array<{ remove: () => Promise<void> }> = []
    void Promise.all([
      nativeDappBrowser.addListener('request', request => {
        if (evmReadMethods.has(request.method)) { void readRequestHandler.current(request); return }
        pendingIds.current.add(request.id)
        setQueue(current => current.some(item => item.id === request.id) ? current : [...current, request])
      }),
      nativeDappBrowser.addListener('requestCancelled', request => {
        pendingIds.current.delete(request.id)
        setQueue(current => current.filter(item => item.id !== request.id))
        setNotice(request.reason)
      }),
      nativeDappBrowser.addListener('closed', () => setBrowserOpen(false)),
    ]).then(installed => {
      if (!active) installed.forEach(handle => void handle.remove())
      else { handles.push(...installed); setListenersReady(true) }
    }).catch(() => setError('PDAO could not start the in-app browser.'))
    void listWallets().then(records => {
      if (!active) return
      setWallets(records)
      setWalletId(records.find(record => record.evmAddress)?.id ?? '')
      setSolanaWalletId(records.find(record => record.solanaAddress)?.id ?? '')
      setWalletsLoaded(true)
    }).catch(() => { if (active) { setError('PDAO could not load the local wallet vault.'); setWalletsLoaded(true) } })
    return () => { active = false; handles.forEach(handle => void handle.remove()) }
    // The native event listeners are installed once; the ref keeps their handler current.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAndroid])

  useEffect(() => {
    if (!isAndroid) return
    void nativeDappBrowser.setNetwork({ chainId: networkId }).catch(() => {
      setError('PDAO could not sync the browser network. Close and reopen the browser before continuing.')
    })
  }, [isAndroid, networkId])

  useEffect(() => {
    setReview(null); setSolanaReview(null); setAcknowledgedUnknownProgram(false); setAcknowledgedEvmCall(false); setPassphrase(''); setError('')
    if (!item || item.method !== 'pdao_solana_sign_transaction' && item.method !== 'pdao_solana_sign_and_send_transaction') return
    const payload = requestData(item)
    if (typeof payload?.transaction !== 'string' || typeof payload.account !== 'string') return
    let active = true
    setSolanaReviewLoading(true)
    void (async () => {
      try {
        const genesisHash = await solanaConnection.getGenesisHash()
        if (genesisHash !== SOLANA_MAINNET_GENESIS_HASH) throw new Error('This website request is not connected to Solana Mainnet.')
        const connection = solanaConnection
        const addresses = solanaDappLookupTableAddresses(payload.transaction as string)
        const tables = await Promise.all(addresses.map(async address => {
          const key = new PublicKey(address)
          const { value } = await connection.getAddressLookupTable(key, { commitment: 'confirmed' })
          if (!value || value.key.toBase58() !== address) throw new Error('A transaction address table is unavailable. Ask the website for a fresh transaction.')
          return value
        }))
        const decoded = inspectSolanaDappTransaction(payload.transaction as string, payload.account as string, tables)
        const details = await resolveSolanaDappTokenTransfers(decoded, connection)
        isLiveRequest(item.id, pendingIds)
        if (active) setSolanaReview(details)
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'PDAO could not review this Solana transaction.')
      } finally { if (active) setSolanaReviewLoading(false) }
    })()
    return () => { active = false }
  }, [item?.id, requestedSolanaTransaction, requestedSolanaAccount, solanaReviewAttempt, solanaConnection])

  async function respond(options: Parameters<typeof nativeDappBrowser.respond>[0]) {
    await nativeDappBrowser.respond(options)
    pendingIds.current.delete(options.id)
    setQueue(current => current.filter(entry => entry.id !== options.id))
    setPassphrase(''); setReview(null); setSolanaReview(null)
  }

  async function handleRead(request: NativeDappRequest) {
    if (!evmReadMethods.has(request.method) || request.params.length > 8 || JSON.stringify(request.params).length > 32_768) {
      try { await nativeDappBrowser.respond({ id: request.id, error: { code: -32602, message: 'The website sent invalid network parameters.' } }) } catch { /* request expired */ }
      return
    }
    const selectedNetwork = networks.find(entry => entry.chainId === networkIdRef.current)
    if (!selectedNetwork) {
      try { await nativeDappBrowser.respond({ id: request.id, error: { code: -32000, message: 'The selected network is unavailable.' } }) } catch { /* request expired */ }
      return
    }
    try {
      const result = await rpc.read('evm', request.method, request.params, value => value, false, false, selectedNetwork.id)
      await nativeDappBrowser.respond({ id: request.id, result })
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'The network request could not be completed.'
      try { await nativeDappBrowser.respond({ id: request.id, error: { code: -32000, message } }) } catch { /* request expired */ }
    }
  }
  readRequestHandler.current = handleRead

  async function rejectRequest() {
    if (!item || busy) return
    setBusy(true); setError('')
    const unsupportedChain = item.method === 'wallet_switchEthereumChain' && !nativeDappNetworkFromChainId(requestData(item)?.chainId)
    try { await respond({ id: item.id, error: unsupportedChain
      ? { code: 4902, message: 'This network is not available in PDAO Wallet.' }
      : { code: 4001, message: 'The request was rejected in PDAO Wallet.' } }); setNotice('Request rejected.') }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'This request has expired.') }
    finally { setBusy(false) }
  }

  async function approveConnection() {
    if (!item || item.method !== 'eth_requestAccounts' || !selectedWallet || !network || busy) return
    setBusy(true); setError('')
    try {
      await respond({ id: item.id, result: [selectedWallet.evmAddress], chainId: network.chainId })
      setNotice(`Connected ${displayAddress(selectedWallet.evmAddress)} to ${item.origin} for this browser session.`)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not approve this connection.') }
    finally { setBusy(false) }
  }

  async function approveSolanaConnection() {
    if (!item || item.method !== 'pdao_solana_connect' || !selectedSolanaWallet || busy) return
    setBusy(true); setError('')
    try { await respond({ id: item.id, result: { address: selectedSolanaWallet.solanaAddress } }); setNotice('Solana account connected to this website session.') }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not connect the Solana account.') }
    finally { setBusy(false) }
  }

  async function prepareEvmTransaction() {
    if (!item || item.method !== 'eth_sendTransaction' || !selectedWallet || !network) return
    const transaction = requestData(item)
    try {
      if (typeof transaction?.from !== 'string' || transaction.from.toLowerCase() !== selectedWallet.evmAddress.toLowerCase()) throw new Error('The requested account does not match the selected PDAO wallet.')
      if (typeof transaction.to !== 'string') throw new Error('Contract creation requests are not supported in this browser.')
      const data = transaction.data === undefined ? undefined : typeof transaction.data === 'string' ? transaction.data : (() => { throw new Error('The contract action data is invalid.') })()
      const call = inspectEvmDappCall(data)
      const requestChain = nativeDappNetworkFromChainId(transaction.chainId)
      if (transaction.chainId !== undefined && (!requestChain || requestChain.id !== network.id)) throw new Error('The request network changed. Switch networks and request a new transaction.')
      const amount = formatUnits(hexValue(transaction.value ?? '0x0'), 18)
      const intent = nativeIntent(`dapp:${item.id}`, 'evm', selectedWallet.evmAddress, transaction.to, amount, network.id, data)
      setReview(await prepareNativeReview(rpc, intent))
      setAcknowledgedEvmCall(false)
      setError(''); setNotice(call ? 'Review the contract action, destination and network fee before approving.' : 'Review the destination, amount and network fee before approving.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'PDAO could not prepare this transfer.') }
  }

  async function approveEvmTransaction() {
    if (!item || item.method !== 'eth_sendTransaction' || !review || review.chain !== 'evm' || !network || !selectedWallet || busy) return
    setBusy(true); setError(''); setNotice('Checking the request and preparing the transfer…')
    try {
      isLiveRequest(item.id, pendingIds)
      const transaction = requestData(item)
      if (!transaction || typeof transaction.from !== 'string' || typeof transaction.to !== 'string') throw new Error('This transaction request is incomplete. Open it again from the website.')
      const data = transaction.data === undefined ? undefined : typeof transaction.data === 'string' ? transaction.data : (() => { throw new Error('The contract action data is invalid.') })()
      const call = inspectEvmDappCall(data)
      const amount = formatUnits(hexValue(transaction.value ?? '0x0'), 18)
      const currentIntent = nativeIntent(`dapp:${item.id}`, 'evm', selectedWallet.evmAddress, transaction.to, amount, network.id, data)
      if (!sameNativeIntent(review.intent, currentIntent)) throw new Error('The website changed this transaction. Review the updated request before approving.')
      if (call?.requiresAcknowledgement && !acknowledgedEvmCall) throw new Error('Review and acknowledge the contract action before signing.')
      const transfer = reviewedEvmTransfer(review)
      const sent = await submitNativeTransfer({
        rpc, review, storage: window.localStorage,
        async assertCurrent() { isLiveRequest(item.id, pendingIds) },
        async sign() {
          const { gas, nonce, chainId, type, ...transactionFields } = transfer
          const signingTransfer = {
            ...transactionFields,
            gasLimit: BigInt(gas),
            nonce: Number(BigInt(nonce)),
            chainId: BigInt(chainId),
            type: type === '0x2' ? 2 as const : 0 as const,
          }
          const wire = await signNativeEvmTransaction(selectedWallet, passphrase || undefined, signingTransfer)
          return { wire, reference: reviewedEvmReference(review, wire) }
        },
        onPending() {},
      })
      if (!sent.reference || !sent.acknowledged) throw new Error('The network response is uncertain. Check the pending transfer in PDAO before retrying.')
      await respond({ id: item.id, result: sent.reference })
      setNotice('Transfer submitted. The website received its transaction reference.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'PDAO could not complete this transfer.') }
    finally { setBusy(false) }
  }

  async function approvePersonalSign() {
    if (!item || item.method !== 'personal_sign' || !selectedWallet || busy) return
    setBusy(true); setError('')
    try {
      if (!personalMessageReview) throw new Error('The message or selected account is invalid.')
      const assertActive = () => {
        isLiveRequest(item.id, pendingIds)
        if (personalSignData(item, selectedWallet.evmAddress)?.message.toLowerCase() !== personalMessageReview.hex) {
          throw new Error('The website message changed. Review it again before signing.')
        }
      }
      const signature = await signReviewedEvmMessage(personalMessageReview, selectedWallet.evmAddress, assertActive,
        bytes => signNativeEvmMessage(selectedWallet, passphrase || undefined, bytes))
      await respond({ id: item.id, result: signature })
      setNotice('Message signed for this website. No transaction was sent.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'PDAO could not sign this message.') }
    finally { setBusy(false) }
  }

  async function approveTypedData() {
    if (!item || item.method !== 'eth_signTypedData_v4' || !selectedWallet || !network || busy || !acknowledgedEvmCall) return
    setBusy(true); setError(''); setNotice('Validating the signature request…')
    try {
      isLiveRequest(item.id, pendingIds)
      const typed = typedDataReview
      if (!typed || typed.signerMismatch.length > 0 || inspectEvmTypedDataRequest(item.params, selectedWallet.evmAddress, network.chainId).digest !== typed.digest) {
        throw new Error('The signature request changed. Review the current message before approving.')
      }
      const signature = await signNativeEvmTypedData(
        selectedWallet, passphrase || undefined, typed.domain, typed.types, typed.message,
      )
      isLiveRequest(item.id, pendingIds)
      if (inspectEvmTypedDataRequest(item.params, selectedWallet.evmAddress, network.chainId).digest !== typed.digest) {
        throw new Error('The signature request changed while signing. Review the current message before approving.')
      }
      const recovered = verifyTypedData(typed.domain, typed.types, typed.message, signature)
      if (recovered.toLowerCase() !== selectedWallet.evmAddress.toLowerCase()) throw new Error('The signature did not match the selected PDAO account.')
      await respond({ id: item.id, result: signature })
      setNotice('Typed message signed. PDAO did not submit a transaction.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'PDAO could not validate this signature request.') }
    finally { setBusy(false) }
  }

  async function approveSolanaSignature() {
    if (!item || !selectedSolanaWallet || busy) return
    const payload = requestData(item)
    if (item.method === 'pdao_solana_sign_message') {
      if (typeof payload?.account !== 'string' || payload.account !== selectedSolanaWallet.solanaAddress || typeof payload.message !== 'string') { setError('The account or message does not match this PDAO wallet.'); return }
      setBusy(true); setError('')
      try {
        const reviewedMessage = solanaMessageReview
        if (!reviewedMessage) throw new Error('Review the current Solana message before signing.')
        const assertActive = () => {
          isLiveRequest(item.id, pendingIds)
          const current = requestData(item)
          if (current?.account !== selectedSolanaWallet.solanaAddress || typeof current?.message !== 'string' ||
            reviewDappMessage(base64ToBytes(current.message)).hex !== reviewedMessage.hex) {
            throw new Error('The website message changed. Review it again before signing.')
          }
        }
        const signature = await signReviewedSolanaMessage(reviewedMessage, selectedSolanaWallet.solanaAddress, assertActive,
          bytes => signSolanaMessage(selectedSolanaWallet, passphrase || undefined, bytes, selectedSolanaWallet.solanaAddress))
        try { await respond({ id: item.id, result: { signature: bytesToBase64(signature) } }) }
        finally { signature.fill(0) }
        setNotice('Message signed for this website. No transaction was sent.')
      } catch (reason) { setError(reason instanceof Error ? reason.message : 'PDAO could not sign this message.') }
      finally { setBusy(false) }
      return
    }
    if (item.method !== 'pdao_solana_sign_transaction' && item.method !== 'pdao_solana_sign_and_send_transaction') return
    if (typeof payload?.transaction !== 'string' || payload.account !== selectedSolanaWallet.solanaAddress || !solanaReview || !solanaReviewMatchesRequest) return
    if (payload.chain !== 'solana:mainnet') { setError('PDAO only signs Solana Mainnet requests in this browser.'); return }
    if (solanaReview.instructions.some(instruction => instruction.requiresAttention) && !acknowledgedUnknownProgram) return
    setBusy(true); setError(''); setNotice('Reviewing one final time before signing…')
    const transaction = payload.transaction
    try {
      isLiveRequest(item.id, pendingIds)
      const refreshed = await refreshSolanaDappTransactionReview(solanaReview, transaction, selectedSolanaWallet.solanaAddress, solanaConnection)
      if (refreshed.detailsChanged) {
        setSolanaReview(refreshed.review)
        setAcknowledgedUnknownProgram(false)
        throw new Error('A Solana token account changed while this request was open. Review the updated recipient details before signing.')
      }
      if (await solanaConnection.getGenesisHash() !== SOLANA_MAINNET_GENESIS_HASH) throw new Error('This wallet is not connected to Solana Mainnet.')
      const prepared: PreparedSolanaTransaction = {
        transactionBase64: transaction,
        version: solanaReview.version === 0 ? 'v0' : 'legacy',
        requiredSigners: solanaReview.requiredSigners,
      }
      setNotice('Checking this transaction with Solana before asking for a signature…')
      await simulateSolanaDappTransaction(transaction, solanaConnection, { minContextSlot: refreshed.review.tokenAccountsContextSlot })
      isLiveRequest(item.id, pendingIds)
      const signed = await signPreparedSolanaTransaction(selectedSolanaWallet, passphrase || undefined, prepared, selectedSolanaWallet.solanaAddress)
      isLiveRequest(item.id, pendingIds)
      verifyWalletConnectSolanaSignedTransaction(transaction, signed, selectedSolanaWallet.solanaAddress, item.method === 'pdao_solana_sign_and_send_transaction')
      if (item.method === 'pdao_solana_sign_transaction') {
        await respond({ id: item.id, result: { signedTransaction: signed } })
        setNotice('Signed transaction returned to the website. PDAO did not submit it.')
      } else {
        const connection = solanaConnection
        const genesisHash = await connection.getGenesisHash()
        if (genesisHash !== SOLANA_MAINNET_GENESIS_HASH) throw new Error('This wallet is not connected to Solana Mainnet.')
        isLiveRequest(item.id, pendingIds)
        const signature = await connection.sendRawTransaction(base64ToBytes(signed), {
          skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 2n,
          minContextSlot: refreshed.review.tokenAccountsContextSlot === undefined ? undefined : BigInt(refreshed.review.tokenAccountsContextSlot),
        })
        try {
          await respond({ id: item.id, result: { signature } })
          setNotice('Transaction submitted on Solana Mainnet. The website received its signature.')
        } catch {
          setNotice(`Transaction submitted (${signature}). Check Activity before retrying.`)
          setError('The website session ended after submission. Check the transaction status in PDAO before trying again.')
          return
        }
        void connection.confirmTransaction(signature, 'confirmed').then(result => {
          if (result.value.err) setNotice(`The network rejected transaction ${signature}. Review its status before retrying.`)
          else setNotice(`Transaction confirmed on Solana Mainnet · ${signature}`)
        }).catch(() => setNotice(`Transaction submitted (${signature}). Confirmation is still pending; check Activity before retrying.`))
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'PDAO could not sign this Solana transaction.') }
    finally { setBusy(false) }
  }

  async function approveNetworkSwitch() {
    if (!item || item.method !== 'wallet_switchEthereumChain' || !network || busy) return
    setBusy(true); setError('')
    try { networkIdRef.current = network.chainId; setNetworkId(network.chainId); await respond({ id: item.id, result: null, chainId: network.chainId }); setNotice(`Switched this browser session to ${network.label}.`) }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not switch the network.') }
    finally { setBusy(false) }
  }

  async function openBrowser() {
    const secureUrl = validDappBrowserUrl(url)
    if (!secureUrl) { setError('Enter a valid HTTPS website address.'); return }
    setError(''); setNotice('')
    try {
      await nativeDappBrowser.setNetwork({ chainId: networkIdRef.current })
      await nativeDappBrowser.open({ url: secureUrl })
      setUrl(secureUrl); setBrowserOpen(true)
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'The secure browser could not be opened.') }
  }
  async function closeBrowser() {
    try { await nativeDappBrowser.close(); setBrowserOpen(false) }
    catch { setError('The in-app browser could not close cleanly.') }
  }

  if (!isAndroid) return null
  const showAccountChoice = item?.method === 'eth_requestAccounts' || item?.method === 'pdao_solana_connect'
  const isSolanaRequest = item?.method.startsWith('pdao_solana_')
  const transaction = item?.method === 'eth_sendTransaction' ? requestData(item) : undefined
  let evmCallReview: ReturnType<typeof inspectEvmDappCall>
  let evmCallInvalid = transaction?.data !== undefined && typeof transaction.data !== 'string'
  try { if (!evmCallInvalid) evmCallReview = inspectEvmDappCall(typeof transaction?.data === 'string' ? transaction.data : undefined) }
  catch { evmCallInvalid = true }
  let typedDataReview: ReturnType<typeof inspectEvmTypedDataRequest> | undefined
  let typedDataInvalid = false
  if (item?.method === 'eth_signTypedData_v4') {
    try {
      if (!network) throw new Error('Choose a supported network before reviewing this signature.')
      typedDataReview = inspectEvmTypedDataRequest(item.params, selectedWallet?.evmAddress, network.chainId)
      if (typedDataReview.signerMismatch.length > 0) typedDataInvalid = true
    } catch { typedDataInvalid = true }
  }
  const personalPayload = item?.method === 'personal_sign' && selectedWallet ? personalSignData(item, selectedWallet.evmAddress) : undefined
  const personalMessageReview = personalPayload
    ? reviewDappMessage(Uint8Array.from(personalPayload.message.slice(2).match(/.{2}/g) ?? [], byte => Number.parseInt(byte, 16))) : undefined
  let solanaMessageReview: ReturnType<typeof reviewDappMessage> | undefined
  if (item?.method === 'pdao_solana_sign_message' && selectedSolanaWallet) {
    try {
      const payload = requestData(item)
      if (typeof payload?.message !== 'string' || payload.account !== selectedSolanaWallet.solanaAddress) throw new Error('Invalid message')
      const bytes = base64ToBytes(payload.message)
      const parsed = parseWalletConnectSolanaMessage({ pubkey: payload.account, message: bs58.encode(bytes) }, selectedSolanaWallet.solanaAddress)
      solanaMessageReview = reviewDappMessage(parsed.message)
    } catch { /* Invalid and transaction-shaped messages cannot be approved. */ }
  }

  return <section className="native-dapp-workspace dapp-approval-page" aria-label="In-app Web3 browser">
    <header><span className="dapp-approval-mark"><Globe2 size={20} /></span><div><p>PRIVATE WEB3 BROWSER</p><h2>Browse dApps in PDAO</h2></div></header>
    <div className="dapp-approval-card native-dapp-launch-card">
      <label htmlFor="pdao-dapp-url">Website address</label>
      <div className="native-dapp-address-entry"><input id="pdao-dapp-url" type="url" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={url} onChange={event => setUrl(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && listenersReady && walletsLoaded) void openBrowser() }} placeholder="https://app.example" /><button className="button-primary" type="button" onClick={() => void openBrowser()} disabled={!listenersReady || !walletsLoaded}><ArrowUpRight size={16} /> {listenersReady && walletsLoaded ? 'Open' : 'Preparing'}</button></div>
      <p className="dapp-approval-caption"><LockKeyhole size={14} /> Secure websites only. Each connection and signature is reviewed in PDAO before it reaches the site.</p>
      {browserOpen && <div className="native-dapp-active"><span>Browser is open</span><button className="button-secondary" type="button" onClick={() => void closeBrowser()}>Close browser</button></div>}
    </div>
    {item && <div className="dapp-approval-card native-dapp-request">
      <div className="native-dapp-request-top"><p className="dapp-approval-eyebrow">{showAccountChoice ? 'Connection request' : item.method === 'personal_sign' || item.method === 'eth_signTypedData_v4' || item.method === 'pdao_solana_sign_message' ? 'Message signing request' : item.method === 'wallet_switchEthereumChain' ? 'Network change' : 'Transaction request'}</p><span>{queue.length > 1 ? `${queue.length} requests` : 'Review required'}</span></div>
      <h3>{item.origin}</h3>
      <p className="dapp-approval-caption">This website can only use the account and action you approve for this browser session.</p>

      {item.method === 'eth_requestAccounts' && <>
        <label>Choose an EVM wallet<select value={walletId} onChange={event => setWalletId(event.target.value)} disabled={busy}>{!evmWallets.length && <option value="">No local EVM wallet</option>}{evmWallets.map(wallet => <option key={wallet.id} value={wallet.id}>PDAO Wallet · {displayAddress(wallet.evmAddress)}</option>)}</select></label>
        <label>Network<select value={networkId} onChange={event => { networkIdRef.current = event.target.value; setNetworkId(event.target.value) }} disabled={busy}>{networks.map(entry => <option key={entry.chainId} value={entry.chainId}>{entry.label}</option>)}</select></label>
        <p className="dapp-approval-caption">Connecting shares the selected public address. It does not authorize a transaction.</p>
      </>}
      {item.method === 'pdao_solana_connect' && <>
        <label>Choose a Solana wallet<select value={solanaWalletId} onChange={event => setSolanaWalletId(event.target.value)} disabled={busy}>{!solanaWallets.length && <option value="">No local Solana wallet</option>}{solanaWallets.map(wallet => <option key={wallet.id} value={wallet.id}>PDAO Wallet · {displayAddress(wallet.solanaAddress)}</option>)}</select></label>
        <p className="dapp-approval-caption">Only this public address is shared with the website. Signing needs a separate approval.</p>
      </>}
      {item.method === 'wallet_switchEthereumChain' && <>
        <div className="dapp-approval-facts"><div><span>Website requested</span><b>{nativeDappNetworkFromChainId(requestData(item)?.chainId)?.label ?? 'Unsupported network'}</b></div></div>
        <p className="dapp-approval-caption">{network ? `PDAO will switch this website session to ${network.label}.` : 'This network is not available in PDAO Wallet.'}</p>
      </>}
      {item.method === 'eth_sendTransaction' && <>
        <div className="dapp-approval-review"><h4>{evmCallReview?.title ?? 'Native coin transfer'}</h4>
        <div className="dapp-approval-facts">
          <div><span>Network</span><b>{network?.label ?? 'Unsupported network'}</b></div>
          <div><span>From</span><code>{typeof transaction?.from === 'string' ? displayAddress(transaction.from) : 'Unknown'}</code></div>
          <div><span>To</span><code>{typeof transaction?.to === 'string' ? transaction.to : 'Invalid recipient'}</code></div>
          <div><span>{evmCallReview ? 'Network amount' : 'Amount'}</span><b>{(() => { try { return nativeAmountLabel('evm', hexValue(transaction?.value ?? '0x0'), network?.id) } catch { return 'Invalid amount' } })()}</b></div>
        </div>
        {evmCallReview?.details.map(detail => <div className="dapp-approval-review-row" key={detail.label}><span>{detail.label}</span><code>{detail.value}</code></div>)}
        {evmCallReview?.warning && <p className="dapp-approval-caption">{evmCallReview.warning}</p>}
        {evmCallReview && <details><summary>Request details</summary><p>Method · <code>{evmCallReview.method}</code></p><pre className="dapp-approval-message">{typeof transaction?.data === 'string' ? transaction.data : ''}</pre></details>}
        {evmCallReview?.requiresAcknowledgement && <label className="dapp-approval-check"><input type="checkbox" checked={acknowledgedEvmCall} onChange={event => setAcknowledgedEvmCall(event.target.checked)} disabled={busy} /><span>I reviewed this contract action and want to continue.</span></label>}
        {evmCallInvalid && <p className="dapp-approval-error" role="alert">This contract request cannot be decoded safely.</p>}
        {review?.chain === 'evm' && <div className="dapp-approval-review"><h4>Before signing</h4><div><span>Estimated network fee</span><b>{nativeAmountLabel('evm', review.feeUnits, network?.id)}</b></div><div><span>Maximum debit</span><b>{nativeMaximumDebitLabel(review)}</b></div></div>}
        {!review && <button className="button-secondary" type="button" onClick={() => void prepareEvmTransaction()} disabled={busy || !selectedWallet || !network || evmCallInvalid}>Review transaction</button>}
        {selectedWallet && !isUnlocked && <label>Wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>}
        </div>
      </>}
      {item.method === 'personal_sign' && <>
        <div className="dapp-approval-review"><h4>Message requested by this site</h4><pre className="dapp-approval-message">{personalPayload ? personalMessageReview?.preview : 'Invalid or unsupported message.'}</pre><p>Only this message is signed. PDAO will not submit a transaction.</p></div>
        {selectedWallet && !isUnlocked && <label>Wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>}
      </>}
      {item.method === 'eth_signTypedData_v4' && <>
        <div className="dapp-approval-review"><h4>Signature requested by this site</h4>
          {typedDataReview ? <>
            <div><span>Application</span><b>{typedDataReview.domainName}</b></div>
            <div><span>Action type</span><b>{typedDataReview.primaryType}</b></div>
            <div><span>Network</span><b>{network?.label ?? 'Unsupported network'}{typedDataReview.chainId !== undefined && ` · ${typedDataReview.chainId}`}</b></div>
            {typedDataReview.verifyingContract && <div><span>Contract</span><code>{typedDataReview.verifyingContract}</code></div>}
            {typedDataReview.signerMismatch.length > 0 && <p className="dapp-typed-data-danger" role="alert">The signed account field does not match the selected PDAO wallet ({typedDataReview.signerMismatch.join(', ')}). Signing is disabled.</p>}
            {typedDataReview.potentialAuthorization && <p className="dapp-typed-data-danger">Permission signature: check the spender and raw amount carefully. Token decimals are not inferred here.</p>}
            {typedDataReview.reviewFields.length > 0 && <div className="dapp-typed-data-fields" aria-label="Important signed fields">{typedDataReview.reviewFields.map(field => <div key={field.path}><span>{field.label} · {field.path}</span><code>{field.value}</code></div>)}</div>}
            {typedDataReview.warnings.length > 0 && <ul className="dapp-typed-data-warnings" aria-label="Signature safety notes">{typedDataReview.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
            <details><summary>Review all signature fields</summary><pre className="dapp-approval-message">{typedDataReview.payloadJson}</pre></details>
            <label className="dapp-approval-check"><input type="checkbox" checked={acknowledgedEvmCall} onChange={event => setAcknowledgedEvmCall(event.target.checked)} disabled={busy} /><span>I reviewed these fields and understand this signature can authorize an action without a transaction.</span></label>
          </> : <p className="dapp-approval-error" role="alert">This typed signature does not match the selected account or network.</p>}
          <p>Only this typed message will be signed. PDAO will not submit a transaction.</p>
        </div>
        {selectedWallet && !isUnlocked && <label>Wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>}
      </>}
      {isSolanaRequest && item.method !== 'pdao_solana_connect' && <>
        <div className="dapp-approval-facts"><div><span>Network</span><b>Solana Mainnet</b></div><div><span>Wallet</span><code>{selectedSolanaWallet ? displayAddress(selectedSolanaWallet.solanaAddress) : 'Choose a Solana wallet'}</code></div><div><span>Action</span><b>{item.method === 'pdao_solana_sign_message' ? 'Sign message' : item.method === 'pdao_solana_sign_and_send_transaction' ? 'Review and send transaction' : 'Sign transaction'}</b></div></div>
        {item.method === 'pdao_solana_sign_message' && typeof requestData(item)?.message === 'string' && <div className="dapp-approval-review"><h4>Message requested by this site</h4><pre className="dapp-approval-message">{solanaMessageReview?.preview ?? 'This message cannot be approved. Ask the app to send transactions through its transaction request method.'}</pre><p>Never sign a message containing recovery words or private keys.</p></div>}
        {(item.method === 'pdao_solana_sign_transaction' || item.method === 'pdao_solana_sign_and_send_transaction') && solanaReview && solanaReviewMatchesRequest && <div className="dapp-approval-review"><h4>Transaction requested by this site</h4><div><span>Fee payer</span><code>{solanaReview.feePayer}</code></div><ol className="dapp-solana-instructions">{solanaReview.instructions.map((instruction, index) => <li key={`${instruction.programId}:${index}`}><b>{index + 1}. {instruction.summary}</b><span>{instruction.programName}</span><details><summary>Transaction details</summary><p>Program · <code>{instruction.programId}</code></p><p>Accounts · {instruction.accounts.length}</p><ul>{instruction.accounts.map((account, accountIndex) => <li key={`${account}:${accountIndex}`}><code>{account}</code></li>)}</ul><p>Instruction data · <code>{instruction.dataHex || '(empty)'}</code></p></details></li>)}</ol>
          {solanaReview.instructions.some(instruction => instruction.requiresAttention) && <label className="dapp-approval-check"><input type="checkbox" checked={acknowledgedUnknownProgram} onChange={event => setAcknowledgedUnknownProgram(event.target.checked)} disabled={busy} /><span>I understand PDAO cannot fully explain every part of this transaction and still want to sign it.</span></label>}
          <p>{item.method === 'pdao_solana_sign_and_send_transaction' ? 'PDAO will submit this reviewed transaction after you approve.' : 'The signed transaction is returned to the website. PDAO does not submit it.'}</p></div>}
        {(item.method === 'pdao_solana_sign_transaction' || item.method === 'pdao_solana_sign_and_send_transaction') && !solanaReview && <button className="button-secondary" type="button" onClick={() => { setError(''); setSolanaReviewAttempt(value => value + 1) }} disabled={busy || solanaReviewLoading}>{solanaReviewLoading ? 'Loading transaction details…' : 'Load transaction details'}</button>}
        {item.method === 'pdao_solana_sign_message' && selectedSolanaWallet && !isWalletSessionUnlocked(selectedSolanaWallet.id) && <label>Wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>}
        {(item.method === 'pdao_solana_sign_transaction' || item.method === 'pdao_solana_sign_and_send_transaction') && selectedSolanaWallet && !isWalletSessionUnlocked(selectedSolanaWallet.id) && <label>Wallet passphrase<input type="password" autoComplete="current-password" value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>}
      </>}
      <div className="dapp-approval-actions"><button className="button-secondary" type="button" onClick={() => void rejectRequest()} disabled={busy}>Reject</button>
        {item.method === 'eth_requestAccounts' && <button className="button-primary" type="button" onClick={() => void approveConnection()} disabled={busy || !selectedWallet}>Connect this website</button>}
        {item.method === 'pdao_solana_connect' && <button className="button-primary" type="button" onClick={() => void approveSolanaConnection()} disabled={busy || !selectedSolanaWallet}>Connect this website</button>}
        {item.method === 'wallet_switchEthereumChain' && <button className="button-primary" type="button" onClick={() => void approveNetworkSwitch()} disabled={busy || !network}>Approve network</button>}
        {item.method === 'eth_sendTransaction' && (review ? <button className="button-primary" type="button" onClick={() => void approveEvmTransaction()} disabled={busy || !selectedWallet || !isUnlocked && !passphrase || evmCallInvalid || Boolean(evmCallReview?.requiresAcknowledgement && !acknowledgedEvmCall)}>Approve and send</button> : <button className="button-primary" type="button" onClick={() => void prepareEvmTransaction()} disabled={busy || !selectedWallet || !network || evmCallInvalid}>Review transaction</button>)}
        {item.method === 'personal_sign' && <button className="button-primary" type="button" onClick={() => void approvePersonalSign()} disabled={busy || !selectedWallet || !personalPayload || !isUnlocked && !passphrase}>Sign message</button>}
        {item.method === 'eth_signTypedData_v4' && <button className="button-primary" type="button" onClick={() => void approveTypedData()} disabled={busy || !selectedWallet || !typedDataReview || typedDataInvalid || !acknowledgedEvmCall || !isUnlocked && !passphrase}>Review and sign</button>}
        {isSolanaRequest && item.method !== 'pdao_solana_connect' && <button className="button-primary" type="button" onClick={() => void approveSolanaSignature()} disabled={busy || !selectedSolanaWallet || !isUnlocked && !passphrase || (item.method === 'pdao_solana_sign_message' && !solanaMessageReview) || (item.method === 'pdao_solana_sign_transaction' || item.method === 'pdao_solana_sign_and_send_transaction') && (!solanaReview || !solanaReviewMatchesRequest || solanaReviewLoading || solanaReview.instructions.some(instruction => instruction.requiresAttention) && !acknowledgedUnknownProgram)}>{item.method === 'pdao_solana_sign_and_send_transaction' ? 'Approve and send' : 'Sign and return'}</button>}
      </div>
      {error && <p className="dapp-approval-error" role="alert">{error}</p>}
    </div>}
    {notice && !item && <p className="dapp-approval-status" role="status">{notice}</p>}
    {error && !item && <p className="dapp-approval-error" role="alert">{error}</p>}
    <p className="native-dapp-note"><X size={14} /> Close the browser to end the website session and disconnect its temporary wallet bridge.</p>
  </section>
}
