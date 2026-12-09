import { useEffect, useMemo, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { Interface, ZeroAddress, formatUnits, getAddress, parseUnits } from 'ethers'
import type { ConnectedExternalWallet } from './lib/externalWallets'
import type { WalletRecord } from './lib/walletVault'
import type { MarketPair } from './lib/marketPair'
import { clearLifiEvmDraft, readLifiEvmDraft, saveLifiEvmDraft } from './lib/lifiEvmDraft'
import EvmTokenPicker from './EvmTokenPicker'
import {
  loadLifiEvmChains,
  loadLifiEvmTokens,
  readLifiEvmStatus,
  requestLifiEvmQuote,
  type LifiEvmChain,
  type LifiEvmQuote,
  type LifiEvmToken,
} from './lib/lifiEvm'
import { authorizeWalletConnectTransaction, isWalletConnectSigner } from './lib/walletConnectSigner'
import { LocalWalletSetup } from './LocalWalletSetup'
import {
  evmFeeRpcFields, evmFeeTransactionFields, maxEvmFeePerGas, reviewEvmFees, type EvmFeeReview,
} from './lib/evmFees'
import './LifiEvmDesk.css'

type Wallet = {
  id: string
  address: string
  name: string
  local?: WalletRecord
  external?: Extract<ConnectedExternalWallet, { chain: 'evm' }>
}

type Props = {
  initialPair?: MarketPair
  connectedWallets: ConnectedExternalWallet[]
  onOpenWallets: () => void
  onRefreshBalances: () => void
  onSignIn?: () => void
}

const erc20 = new Interface([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)',
])
const hashPattern = /^0x[0-9a-f]{64}$/i

function asHex(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length > 66 || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value)) throw new Error(`The network returned an invalid ${label}.`)
  return `0x${BigInt(value).toString(16)}`
}

function rpcUrl(chain: LifiEvmChain): string {
  if (chain.id === 5042) {
    const configured = window.PDAO_CONFIG.publicRpc.arcRpc
    if (configured === 'https://rpc.mainnet.arc.io') return configured
    throw new Error('The configured Arc Mainnet RPC is unavailable.')
  }
  const url = chain.metamask.rpcUrls.find(value => {
    try { return new URL(value).protocol === 'https:' } catch { return false }
  })
  if (!url) throw new Error(`No secure read RPC is available for ${chain.name}.`)
  return url
}

async function readRpc(chain: LifiEvmChain, wallet: Wallet, method: string, params: unknown[]): Promise<unknown> {
  if (wallet.external) return wallet.external.provider.request({ method, params })
  const response = await fetch(rpcUrl(chain), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(12_000),
  })
  if (!response.ok) throw new Error(`${chain.name} RPC returned HTTP ${response.status}.`)
  const body = await response.json() as { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown }
  if (body.jsonrpc !== '2.0' || body.id !== 1 || body.error || !Object.hasOwn(body, 'result')) {
    throw new Error(`${chain.name} RPC could not complete ${method}.`)
  }
  return body.result
}

async function assertWalletNetwork(wallet: Wallet, chain: LifiEvmChain) {
  if (wallet.external) {
    const [accounts, chainId] = await Promise.all([
      wallet.external.provider.request({ method: 'eth_accounts' }),
      wallet.external.provider.request({ method: 'eth_chainId' }),
    ])
    if (!Array.isArray(accounts) || accounts[0]?.toLowerCase() !== wallet.address.toLowerCase()) {
      throw new Error('The selected wallet account changed. Select it again and review the transaction.')
    }
    if (typeof chainId !== 'string' || BigInt(chainId) !== BigInt(chain.id)) {
      throw new Error(`Switch the connected wallet to ${chain.name} before continuing.`)
    }
  } else {
    const chainId = await readRpc(chain, wallet, 'eth_chainId', [])
    if (typeof chainId !== 'string' || BigInt(chainId) !== BigInt(chain.id)) {
      throw new Error(`The configured RPC did not verify ${chain.name}.`)
    }
  }
}

function humanAmount(units: string | undefined, token: LifiEvmToken | undefined) {
  if (!units || !token || !/^\d+$/.test(units)) return '—'
  try { return formatUnits(BigInt(units), token.decimals) } catch { return '—' }
}

function feeAmount(amount: string, token: LifiEvmToken) {
  if (amount.startsWith('0x')) return formatUnits(BigInt(amount), token.decimals)
  if (!/^\d+$/.test(amount)) return '—'
  return formatUnits(BigInt(amount), token.decimals)
}

function actionTransaction(quote: LifiEvmQuote, gas: string, fee: EvmFeeReview, nonce: string) {
  const request = quote.transactionRequest!
  const chainId = quote.action.fromChainId
  return {
    from: getAddress(request.from!),
    to: getAddress(request.to!),
    data: request.data!,
    value: asHex(request.value ?? '0x0', 'transaction value'),
    gas,
    ...evmFeeRpcFields(fee),
    nonce,
    chainId: `0x${chainId.toString(16)}`,
  }
}

export default function LifiEvmDesk({ initialPair, connectedWallets, onOpenWallets, onRefreshBalances, onSignIn }: Props) {
  const { isAuthenticated, isLoading: authLoading, getAccessTokenSilently, user } = useAuth0()
  const [initialDraft] = useState(() => readLifiEvmDraft())
  const [chains, setChains] = useState<LifiEvmChain[]>([])
  const [chainError, setChainError] = useState('')
  const [walletRecords, setWalletRecords] = useState<WalletRecord[]>([])
  const [walletId, setWalletId] = useState(initialDraft?.walletId ?? '')
  const [fromChainId, setFromChainId] = useState(initialPair ? 1 : initialDraft?.fromChainId ?? 1)
  const [toChainId, setToChainId] = useState(initialPair ? 1 : initialDraft?.toChainId ?? 8453)
  const [tokens, setTokens] = useState<Record<number, LifiEvmToken[]>>({})
  const [fromTokenAddress, setFromTokenAddress] = useState(initialPair?.pay.address ?? initialDraft?.fromTokenAddress ?? '')
  const [toTokenAddress, setToTokenAddress] = useState(initialPair?.receive.address ?? initialDraft?.toTokenAddress ?? '')
  const [amount, setAmount] = useState(initialDraft?.amount ?? '')
  const [slippage, setSlippage] = useState(initialDraft?.slippage ?? '0.5')
  const [quote, setQuote] = useState<LifiEvmQuote | null>(null)
  const [sourceGasFee, setSourceGasFee] = useState('')
  const [needsApproval, setNeedsApproval] = useState(false)
  const [approvalHash, setApprovalHash] = useState('')
  const [transactionHash, setTransactionHash] = useState('')
  const [executionPending, setExecutionPending] = useState(false)
  const [status, setStatus] = useState('')
  const [statusHashInput, setStatusHashInput] = useState('')
  const [password, setPassword] = useState('')
  const [localWalletUnlocked, setLocalWalletUnlocked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (isAuthenticated && user?.sub) clearLifiEvmDraft()
  }, [isAuthenticated, user?.sub])

  const wallets = useMemo<Wallet[]>(() => [
    ...walletRecords.filter(local => local.evmAddress).map(local => ({
      id: `local:${local.id}`, address: local.evmAddress, name: 'PDAO Wallet', local,
    })),
    ...connectedWallets.flatMap(external => external.chain === 'evm'
      ? [{ id: external.id, address: external.address, name: external.name, external }]
      : []),
  ], [walletRecords, connectedWallets])
  const selected = wallets.find(wallet => wallet.id === walletId)
  const fromChain = chains.find(chain => chain.id === fromChainId)
  const toChain = chains.find(chain => chain.id === toChainId)
  const fromToken = tokens[fromChainId]?.find(token => token.address.toLowerCase() === fromTokenAddress.toLowerCase())
  const toToken = tokens[toChainId]?.find(token => token.address.toLowerCase() === toTokenAddress.toLowerCase())
  const walletIsOnSource = !selected?.external || selected.external.chainId.toLowerCase() === `0x${fromChainId.toString(16)}`
  const fromAmount = (() => {
    try {
      if (!fromToken || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(amount)) return ''
      const units = parseUnits(amount, fromToken.decimals)
      return units > 0n ? units.toString() : ''
    } catch { return '' }
  })()

  useEffect(() => {
    if (!selected?.local) {
      setLocalWalletUnlocked(false)
      return
    }
    setLocalWalletUnlocked(false)
    setPassword('')
    let active = true
    const refresh = () => void import('./lib/walletVault').then(({ isWalletSessionUnlocked }) => {
      if (active) setLocalWalletUnlocked(isWalletSessionUnlocked(selected.local!.id))
    })
    refresh()
    const timer = window.setInterval(refresh, 10_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [selected?.local?.id])

  useEffect(() => {
    let active = true
    void loadLifiEvmChains()
      .then(result => { if (active) { setChains(result); setChainError('') } })
      .catch(reason => { if (active) setChainError(reason instanceof Error ? reason.message : 'Could not load supported EVM networks.') })
    void import('./lib/walletVault').then(module => module.listWallets())
      .then(result => { if (active) setWalletRecords(result) })
      .catch(() => { if (active) setError('Local EVM wallets could not be loaded.') })
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!walletId && connectedWallets.some(wallet => wallet.chain === 'evm')) {
      const first = connectedWallets.find(wallet => wallet.chain === 'evm')
      if (first) setWalletId(first.id)
    }
  }, [connectedWallets, walletId])

  useEffect(() => {
    let active = true
    setQuote(null)
    setNeedsApproval(false)
    setApprovalHash('')
    void loadLifiEvmTokens([...new Set([fromChainId, toChainId])])
      .then(result => {
        if (!active) return
        const combined = { ...result }
        for (const chain of chains.filter(item => [fromChainId, toChainId].includes(item.id))) {
          const native = chain.nativeToken as LifiEvmToken
          const current = combined[chain.id] ?? []
          if (!current.some(token => token.address.toLowerCase() === ZeroAddress.toLowerCase())) {
            combined[chain.id] = [native, ...current]
          }
          combined[chain.id] = combined[chain.id]
            .filter(token => token.address.toLowerCase() === ZeroAddress.toLowerCase() || token.verificationStatus === 'verified')
            .sort((a, b) => {
              const nativeFirst = Number(b.address.toLowerCase() === ZeroAddress.toLowerCase()) - Number(a.address.toLowerCase() === ZeroAddress.toLowerCase())
              return nativeFirst || a.symbol.localeCompare(b.symbol)
            })
        }
        setTokens(combined)
        const fromSupported = (address: string) => combined[fromChainId]?.some(token => token.address.toLowerCase() === address.toLowerCase()) ?? false
        const toSupported = (address: string) => combined[toChainId]?.some(token => token.address.toLowerCase() === address.toLowerCase()) ?? false
        if (initialPair) {
          setFromTokenAddress(initialPair.pay.address)
          setToTokenAddress(initialPair.receive.address)
          setError(!fromSupported(initialPair.pay.address) || !toSupported(initialPair.receive.address)
            ? 'The selected EVM pair is not fully available in the verified LI.FI token lists. Choose verified tokens shown below before requesting a quote.'
            : '')
        } else {
          setFromTokenAddress(current => current && fromSupported(current)
            ? current : combined[fromChainId]?.[0]?.address ?? '')
          setToTokenAddress(current => current && toSupported(current)
            ? current : combined[toChainId]?.[0]?.address ?? '')
        }
      })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : 'Could not load verified EVM tokens.') })
    return () => { active = false }
  }, [fromChainId, toChainId, chains, initialPair?.pay.address, initialPair?.receive.address])

  useEffect(() => {
    if (!selected) return
    try {
      const key = `pdao-lifi-route:${selected.address.toLowerCase()}`
      const raw = sessionStorage.getItem(key)
      if (!raw) return
      const saved = JSON.parse(raw) as { fromChainId?: unknown; toChainId?: unknown; txHash?: unknown; pending?: unknown }
      if (!Number.isSafeInteger(saved.fromChainId) || !Number.isSafeInteger(saved.toChainId) || saved.pending !== true ||
          (typeof saved.txHash !== 'string' && saved.txHash !== '')) return
      setFromChainId(saved.fromChainId as number)
      setToChainId(saved.toChainId as number)
      setTransactionHash(saved.txHash as string)
      setStatusHashInput(saved.txHash as string)
      setExecutionPending(true)
      setStatus(saved.txHash ? 'A submitted route is still being tracked. Check its status before starting another.' :
        'A wallet request may have been submitted. Check the wallet and paste its transaction hash before retrying.')
    } catch { /* Ignore malformed local recovery data. */ }
  }, [selected?.address])

  function savePendingAttempt(hash: string) {
    if (!selected) return
    sessionStorage.setItem(`pdao-lifi-route:${selected.address.toLowerCase()}`, JSON.stringify({
      fromChainId, toChainId, txHash: hash, pending: true,
    }))
    setExecutionPending(true)
  }

  function clearReview() {
    setQuote(null)
    setSourceGasFee('')
    setNeedsApproval(false)
    setApprovalHash('')
    setStatus('')
    setError('')
  }

  async function unlockLocalWallet() {
    if (!selected?.local || !password || busy) return
    setBusy(true)
    setError('')
    try {
      const { unlockWallet } = await import('./lib/walletVault')
      await unlockWallet(selected.local, password)
      setPassword('')
      setLocalWalletUnlocked(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not unlock this wallet on this device.')
    } finally {
      setBusy(false)
    }
  }

  async function prepare() {
    if (!selected || !fromChain || !toChain || !fromToken || !toToken || !fromAmount) {
      throw new Error('Select a wallet, networks, verified tokens and a valid amount.')
    }
    if (fromChainId === toChainId && fromToken.address.toLowerCase() === toToken.address.toLowerCase()) {
      throw new Error('Choose a different output token or network.')
    }
    const tolerance = Number(slippage)
    if (!Number.isFinite(tolerance) || tolerance < 0.05 || tolerance > 5) throw new Error('Slippage must be between 0.05% and 5%.')
    if (!isAuthenticated) throw new Error('Sign in to request a protected quote that includes the PDAO routing fee.')
    await assertWalletNetwork(selected, fromChain)
    const route = await requestLifiEvmQuote({
      fromChainId, toChainId, fromToken, toToken, fromAmount, owner: selected.address,
      slippage: tolerance / 100,
      trustedExecutionTargets: [fromChain.diamondAddress],
      trustedApprovalSpenders: [fromChain.diamondAddress, fromChain.permit2, fromChain.permit2Proxy].filter((value): value is string => !!value),
    }, { getToken: options => getAccessTokenSilently(options) })
    const tx = route.transactionRequest!
    const call = {
      from: selected.address,
      to: getAddress(tx.to!),
      data: tx.data!,
      value: asHex(tx.value ?? '0x0', 'transaction value'),
    }
    await readRpc(fromChain, selected, 'eth_call', [call, 'latest'])
    const [rawGas, fee, rawNonce, rawBalance] = await Promise.all([
      readRpc(fromChain, selected, 'eth_estimateGas', [call]),
      reviewEvmFees(fromChain.id === 5042 ? 'arc' : 'evm', (method, params) => readRpc(fromChain, selected, method, params)),
      readRpc(fromChain, selected, 'eth_getTransactionCount', [selected.address, 'pending']),
      readRpc(fromChain, selected, 'eth_getBalance', [selected.address, 'latest']),
    ])
    const estimatedGas = BigInt(asHex(rawGas, 'gas estimate'))
    if (estimatedGas === 0n || estimatedGas > 10_000_000n) throw new Error('The source transaction gas estimate is outside the wallet safety limit.')
    const gas = `0x${((estimatedGas * 120n + 99n) / 100n).toString(16)}`
    const nonce = BigInt(asHex(rawNonce, 'transaction nonce'))
    if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('The source transaction nonce is out of range.')
    const txValue = BigInt(asHex(call.value, 'transaction value'))
    const balance = BigInt(asHex(rawBalance, 'native balance'))
    const networkFee = BigInt(gas) * maxEvmFeePerGas(fee)
    if (balance < txValue + networkFee) throw new Error(`Not enough ${fromChain.nativeToken.symbol} to cover the transaction and estimated network fee.`)
    if (fromToken.address.toLowerCase() !== ZeroAddress.toLowerCase()) {
      const balanceData = erc20.encodeFunctionData('balanceOf', [selected.address])
      const rawTokenBalance = await readRpc(fromChain, selected, 'eth_call', [{ to: getAddress(fromToken.address), data: balanceData }, 'latest'])
      const [decoded] = erc20.decodeFunctionResult('balanceOf', String(rawTokenBalance))
      if (decoded < BigInt(fromAmount)) throw new Error(`The selected wallet does not have enough ${fromToken.symbol}.`)
      const spender = getAddress(route.estimate.approvalAddress)
      if (spender !== ZeroAddress) {
        const allowanceData = erc20.encodeFunctionData('allowance', [selected.address, spender])
        const rawAllowance = await readRpc(fromChain, selected, 'eth_call', [{ to: getAddress(fromToken.address), data: allowanceData }, 'latest'])
        const [allowance] = erc20.decodeFunctionResult('allowance', String(rawAllowance))
        setNeedsApproval(allowance < BigInt(fromAmount))
      } else {
        setNeedsApproval(false)
      }
    } else {
      setNeedsApproval(false)
    }
    setQuote(route)
    setSourceGasFee(formatUnits(networkFee, fromChain.metamask.nativeCurrency.decimals))
    setStatus('')
    setApprovalHash('')
    return { route, gas, fee, nonce: asHex(rawNonce, 'transaction nonce') }
  }

  async function reviewQuote() {
    if (busy) return
    if (executionPending) {
      setError('A previous route is unresolved. Check its transaction status before starting another.')
      return
    }
    setBusy(true)
    setError('')
    setQuote(null)
    setNeedsApproval(false)
    try { await prepare() }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not prepare a safe route.') }
    finally { setBusy(false) }
  }

  function continueReview() {
    setError('')
    if (!isAuthenticated) {
      saveLifiEvmDraft({
        version: 1,
        fromChainId,
        toChainId,
        fromTokenAddress,
        toTokenAddress,
        amount,
        slippage,
        walletId,
      })
      onSignIn?.()
      return
    }
    if (!selected) {
      onOpenWallets()
      return
    }
    if (!fromChain || !toChain || !fromToken || !toToken || !fromAmount) {
      setError('Choose both networks and verified tokens, then enter an amount greater than zero.')
      return
    }
    if (!walletIsOnSource) {
      setError(`Switch the connected wallet to ${fromChain.name}, then review the route again.`)
      return
    }
    void reviewQuote()
  }

  async function sendApproval() {
    if (!selected || !fromChain || !fromToken || !quote || !fromAmount || busy) return
    setBusy(true)
    setError('')
    try {
      await assertWalletNetwork(selected, fromChain)
      const spender = getAddress(quote.estimate.approvalAddress)
      const data = erc20.encodeFunctionData('approve', [spender, BigInt(fromAmount)])
      const call = { from: selected.address, to: getAddress(fromToken.address), data, value: '0x0' }
      const simulation = await readRpc(fromChain, selected, 'eth_call', [call, 'latest'])
      if (typeof simulation !== 'string' || simulation === '0x') throw new Error('The token did not return a successful approval simulation.')
      const [approvalResult] = erc20.decodeFunctionResult('approve', simulation)
      if (approvalResult !== true) throw new Error('The token rejected the exact approval simulation.')
      const [gasResult, fee, nonceResult, nativeBalanceResult] = await Promise.all([
        readRpc(fromChain, selected, 'eth_estimateGas', [call]),
        reviewEvmFees(fromChain.id === 5042 ? 'arc' : 'evm', (method, params) => readRpc(fromChain, selected, method, params)),
        readRpc(fromChain, selected, 'eth_getTransactionCount', [selected.address, 'pending']),
        readRpc(fromChain, selected, 'eth_getBalance', [selected.address, 'latest']),
      ])
      const gas = `0x${((BigInt(asHex(gasResult, 'approval gas estimate')) * 120n + 99n) / 100n).toString(16)}`
      const nonce = asHex(nonceResult, 'transaction nonce')
      if (BigInt(asHex(nativeBalanceResult, 'native balance')) < BigInt(gas) * maxEvmFeePerGas(fee)) {
        throw new Error(`Not enough ${fromChain.nativeToken.symbol} to cover the approval network fee.`)
      }
      const allowanceData = erc20.encodeFunctionData('allowance', [selected.address, spender])
      const currentAllowance = await readRpc(fromChain, selected, 'eth_call', [{ to: getAddress(fromToken.address), data: allowanceData }, 'latest'])
      const [allowance] = erc20.decodeFunctionResult('allowance', String(currentAllowance))
      if (allowance >= BigInt(fromAmount)) {
        setNeedsApproval(false)
        setQuote(null)
        setStatus('The exact token allowance is now available. Request a fresh route quote.')
        return
      }
      await assertWalletNetwork(selected, fromChain)
      const localTx = {
        from: getAddress(selected.address), to: getAddress(fromToken.address), data, value: 0n,
        gasLimit: BigInt(gas), ...evmFeeTransactionFields(fee), nonce: Number(BigInt(nonce)), chainId: fromChain.id,
      }
      let result: unknown
      if (selected.external) {
        const tx = {
          from: localTx.from, to: localTx.to, data, value: '0x0', gas, ...evmFeeRpcFields(fee), nonce,
          chainId: `0x${fromChain.id.toString(16)}`,
        }
        if (isWalletConnectSigner(selected.external.provider)) {
          authorizeWalletConnectTransaction(selected.external.provider, tx, Date.now() + 300_000)
        }
        setApprovalHash('unknown')
        try {
          result = await selected.external.provider.request({ method: 'eth_sendTransaction', params: [tx] })
        } catch (reason) {
          if (reason && typeof reason === 'object' && 'code' in reason && reason.code === 4001) {
            setApprovalHash('')
            throw new Error('Wallet declined the approval. The token amount was not approved.')
          }
          throw new Error('Approval outcome is unknown. Check the wallet and enter its original transaction hash before retrying.')
        }
      } else {
        const vault = await import('./lib/walletVault')
        if (!vault.isWalletSessionUnlocked(selected.local!.id)) {
          setLocalWalletUnlocked(false)
          throw new Error('Unlock this wallet on this device before approving the token allowance.')
        }
        const wire = await vault.signNativeEvmTransaction(selected.local!, undefined, localTx)
        const signed = await import('ethers').then(({ Transaction }) => Transaction.from(wire))
        if (!signed.hash || signed.from?.toLowerCase() !== selected.address.toLowerCase() ||
            signed.to?.toLowerCase() !== localTx.to.toLowerCase() || signed.data !== data ||
            signed.value !== 0n || signed.gasLimit !== BigInt(gas) || signed.type !== fee.type ||
            (fee.type === 0 ? signed.gasPrice !== fee.gasPrice
              : signed.maxFeePerGas !== fee.maxFeePerGas || signed.maxPriorityFeePerGas !== fee.maxPriorityFeePerGas) ||
            signed.nonce !== Number(BigInt(nonce)) || signed.chainId !== BigInt(fromChain.id)) {
          throw new Error('The locally signed approval differs from the exact amount and spender review.')
        }
        setApprovalHash(signed.hash)
        const rawHash = await readRpc(fromChain, selected, 'eth_sendRawTransaction', [wire])
        if (typeof rawHash !== 'string' || rawHash.toLowerCase() !== signed.hash.toLowerCase()) {
          throw new Error('The RPC returned a different approval hash. Check only the original signed transaction.')
        }
        result = rawHash
      }
      if (typeof result !== 'string' || !hashPattern.test(result)) {
        throw new Error('The wallet returned no valid approval transaction hash. Check the wallet before retrying.')
      }
      setApprovalHash(result)
      setStatus('Exact approval submitted. Wait for it to confirm, then request a fresh route quote.')
    } catch (reason) {
      if (reason instanceof Error && reason.message.includes('Unlock this wallet')) setLocalWalletUnlocked(false)
      setError(reason instanceof Error ? reason.message : 'The approval request did not complete.')
    } finally { setBusy(false) }
  }

  async function confirmSwap() {
    if (!selected || !fromChain || !quote || busy) return
    setBusy(true)
    setError('')
    try {
      if (needsApproval) throw new Error('Approve the exact token amount first, then review a fresh quote.')
      await assertWalletNetwork(selected, fromChain)
      const route = await requestLifiEvmQuote({
        fromChainId, toChainId, fromToken: fromToken!, toToken: toToken!, fromAmount, owner: selected.address,
        slippage: Number(slippage) / 100,
        trustedExecutionTargets: [fromChain.diamondAddress],
        trustedApprovalSpenders: [fromChain.diamondAddress, fromChain.permit2, fromChain.permit2Proxy].filter((value): value is string => !!value),
      }, { getToken: options => getAccessTokenSilently(options) })
      if (route.estimate.toAmountMin !== quote.estimate.toAmountMin ||
          route.transactionRequest?.to?.toLowerCase() !== quote.transactionRequest?.to?.toLowerCase() ||
          route.transactionRequest?.data !== quote.transactionRequest?.data) {
        setQuote(route)
        throw new Error('The route changed. Review the new output and transaction before signing.')
      }
      const tx = route.transactionRequest!
      const call = {
        from: selected.address, to: getAddress(tx.to!), data: tx.data!,
        value: asHex(tx.value ?? '0x0', 'transaction value'),
      }
      await readRpc(fromChain, selected, 'eth_call', [call, 'latest'])
      const [gasResult, fee, nonceResult] = await Promise.all([
        readRpc(fromChain, selected, 'eth_estimateGas', [call]),
        reviewEvmFees(fromChain.id === 5042 ? 'arc' : 'evm', (method, params) => readRpc(fromChain, selected, method, params)),
        readRpc(fromChain, selected, 'eth_getTransactionCount', [selected.address, 'pending']),
      ])
      const estimatedGas = BigInt(asHex(gasResult, 'gas estimate'))
      if (estimatedGas === 0n || estimatedGas > 10_000_000n) throw new Error('The source transaction gas estimate is outside the wallet safety limit.')
      const gas = `0x${((estimatedGas * 120n + 99n) / 100n).toString(16)}`
      const nonce = asHex(nonceResult, 'transaction nonce')
      if (BigInt(nonce) > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('The source chain returned an invalid transaction nonce.')
      const networkFee = BigInt(gas) * maxEvmFeePerGas(fee)
      const nativeBalance = BigInt(asHex(await readRpc(fromChain, selected, 'eth_getBalance', [selected.address, 'latest']), 'native balance'))
      const txValue = BigInt(asHex(call.value, 'transaction value'))
      if (nativeBalance < txValue + networkFee) throw new Error(`Not enough ${fromChain.nativeToken.symbol} to cover the transaction and estimated network fee.`)
      if (sourceGasFee && networkFee > BigInt(parseUnits(sourceGasFee, fromChain.metamask.nativeCurrency.decimals)) * 105n / 100n) {
        setQuote(route)
        setSourceGasFee(formatUnits(networkFee, fromChain.metamask.nativeCurrency.decimals))
        throw new Error('The maximum network fee increased by more than 5%. Review the updated fee before signing.')
      }
      if (fromToken!.address.toLowerCase() !== ZeroAddress.toLowerCase()) {
        const tokenBalance = await readRpc(fromChain, selected, 'eth_call', [{
          to: getAddress(fromToken!.address), data: erc20.encodeFunctionData('balanceOf', [selected.address]),
        }, 'latest'])
        const [available] = erc20.decodeFunctionResult('balanceOf', String(tokenBalance))
        if (available < BigInt(fromAmount)) throw new Error(`The selected wallet no longer has enough ${fromToken!.symbol}.`)
        const spender = getAddress(route.estimate.approvalAddress)
        const rawAllowance = await readRpc(fromChain, selected, 'eth_call', [{
          to: getAddress(fromToken!.address), data: erc20.encodeFunctionData('allowance', [selected.address, spender]),
        }, 'latest'])
        const [allowance] = erc20.decodeFunctionResult('allowance', String(rawAllowance))
        if (allowance < BigInt(fromAmount)) {
          setQuote(route)
          setNeedsApproval(true)
          throw new Error('The exact token allowance is no longer available. Approve and review a fresh route.')
        }
      }
      const txForWallet = actionTransaction(route, gas, fee, nonce)
      await assertWalletNetwork(selected, fromChain)
      if (selected.external) {
        if (isWalletConnectSigner(selected.external.provider)) {
          authorizeWalletConnectTransaction(selected.external.provider, txForWallet, Date.now() + 300_000)
        }
        savePendingAttempt('')
        setQuote(null)
        setStatus('Wallet request outcome pending. Do not submit again until you confirm whether it was sent.')
        let result: unknown
        try {
          result = await selected.external.provider.request({ method: 'eth_sendTransaction', params: [txForWallet] })
        } catch (reason) {
          if (reason && typeof reason === 'object' && 'code' in reason && reason.code === 4001) {
            sessionStorage.removeItem(`pdao-lifi-route:${selected.address.toLowerCase()}`)
            setExecutionPending(false)
            setStatus('Wallet declined the transaction. Request a new quote if you want to try again.')
            throw new Error('Wallet declined the transaction.')
          }
          throw new Error('Wallet response is unresolved. Check the wallet, then paste the original transaction hash below.')
        }
        if (typeof result !== 'string' || !hashPattern.test(result)) throw new Error('The wallet returned no transaction hash. Check the wallet before retrying.')
        savePendingAttempt(result)
        setTransactionHash(result)
        setStatusHashInput(result)
      } else {
        const vault = await import('./lib/walletVault')
        if (!vault.isWalletSessionUnlocked(selected.local!.id)) {
          setLocalWalletUnlocked(false)
          throw new Error('Unlock this wallet on this device before signing the reviewed route.')
        }
        const localTx = {
          from: getAddress(selected.address), to: getAddress(txForWallet.to), data: txForWallet.data,
          value: BigInt(txForWallet.value), gasLimit: BigInt(txForWallet.gas), ...evmFeeTransactionFields(fee),
          nonce: Number(BigInt(txForWallet.nonce)), chainId: fromChain.id,
        }
        const wire = await vault.signNativeEvmTransaction(selected.local!, undefined, localTx)
        const signed = await import('ethers').then(({ Transaction }) => Transaction.from(wire))
        if (!signed.hash || signed.from?.toLowerCase() !== selected.address.toLowerCase() ||
            signed.to?.toLowerCase() !== txForWallet.to.toLowerCase() || signed.data !== txForWallet.data ||
            signed.value !== BigInt(txForWallet.value) || signed.gasLimit !== BigInt(txForWallet.gas) ||
            signed.type !== fee.type ||
            (fee.type === 0 ? signed.gasPrice !== fee.gasPrice
              : signed.maxFeePerGas !== fee.maxFeePerGas || signed.maxPriorityFeePerGas !== fee.maxPriorityFeePerGas) ||
            signed.nonce !== Number(BigInt(txForWallet.nonce)) ||
            signed.chainId !== BigInt(fromChain.id)) throw new Error('The locally signed transaction differs from the reviewed route.')
        setTransactionHash(signed.hash)
        setStatusHashInput(signed.hash)
        savePendingAttempt(signed.hash)
        setQuote(null)
        const result = await readRpc(fromChain, selected, 'eth_sendRawTransaction', [wire])
        if (typeof result !== 'string' || result.toLowerCase() !== signed.hash.toLowerCase()) {
          throw new Error('The RPC returned a different transaction hash. Check only the original signed transaction.')
        }
        setTransactionHash(signed.hash)
        setStatusHashInput(signed.hash)
      }
      setStatus('Source transaction submitted. Check route status to verify destination delivery and finality.')
      setQuote(null)
      setNeedsApproval(false)
    } catch (reason) {
      if (reason instanceof Error && reason.message.includes('Unlock this wallet')) setLocalWalletUnlocked(false)
      setError(reason instanceof Error ? reason.message : 'The route could not be submitted.')
    } finally { setBusy(false) }
  }

  async function inspectStatus() {
    if (!fromChain || !toChain || busy) return
    if (!isAuthenticated) {
      onSignIn?.()
      return
    }
    const hash = (statusHashInput || transactionHash).trim()
    setBusy(true)
    setError('')
    try {
      const result = await readLifiEvmStatus(
        { txHash: hash, fromChainId: fromChainId, toChainId: toChainId },
        { getToken: options => getAccessTokenSilently(options) },
      )
      const receiving = 'receiving' in result ? result.receiving : undefined
      const destinationHash = receiving && 'txHash' in receiving ? receiving.txHash : undefined
      setStatus(`${result.status}${result.substatus ? ` · ${result.substatus}` : ''}${destinationHash ? ` · destination ${destinationHash}` : ''}`)
      if (result.sending?.txHash) setTransactionHash(result.sending.txHash)
      if (result.status === 'DONE' || result.status === 'FAILED') {
        if (selected) sessionStorage.removeItem(`pdao-lifi-route:${selected.address.toLowerCase()}`)
        setExecutionPending(false)
        if (result.status === 'DONE') onRefreshBalances()
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not verify route status.')
    } finally { setBusy(false) }
  }

  async function inspectApproval() {
    if (!selected || !fromChain || !fromToken || !quote || !hashPattern.test(approvalHash) || busy) return
    setBusy(true)
    setError('')
    try {
      await assertWalletNetwork(selected, fromChain)
      const receipt = await readRpc(fromChain, selected, 'eth_getTransactionReceipt', [approvalHash]) as { status?: unknown; blockNumber?: unknown } | null
      if (!receipt) {
        setStatus('Approval is pending. Do not submit another approval.')
        return
      }
      if (receipt.status !== '0x1' && receipt.status !== '0x01') {
        setNeedsApproval(true)
        throw new Error('The exact token approval reverted. Review the route again before retrying.')
      }
      if (typeof receipt.blockNumber !== 'string') throw new Error('The approval receipt has no inclusion block.')
      const head = await readRpc(fromChain, selected, 'eth_blockNumber', [])
      if (BigInt(asHex(head, 'latest block')) < BigInt(asHex(receipt.blockNumber, 'approval block')) + 1n) {
        setStatus('Approval is included. Waiting for another block before using it.')
        return
      }
      const spender = getAddress(quote.estimate.approvalAddress)
      const data = erc20.encodeFunctionData('allowance', [selected.address, spender])
      const raw = await readRpc(fromChain, selected, 'eth_call', [{ to: getAddress(fromToken.address), data }, 'latest'])
      const [allowance] = erc20.decodeFunctionResult('allowance', String(raw))
      setNeedsApproval(allowance < BigInt(fromAmount))
      setStatus(allowance >= BigInt(fromAmount)
        ? 'Exact token approval confirmed. Request a fresh quote before swapping.'
        : 'Approval is confirmed, but the required allowance is not available. Review the route again.')
      setQuote(null)
      setApprovalHash('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not verify approval finality.')
    } finally { setBusy(false) }
  }

  return <section className="card-surface lifi-evm-desk" aria-label="LI.FI multi-chain EVM trading">
    <header className="eth-swap-heading"><h2>Multi-chain EVM trade</h2><p>Swap or bridge across supported EVM Mainnets, with wallet approval on the source chain.</p></header>
    {chainError && <p role="alert" className="form-error">{chainError}</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
    <div className="lifi-form-grid">
      <label>Pay from network<select disabled={busy || executionPending} value={fromChainId} onChange={event => { clearReview(); setFromChainId(Number(event.target.value)) }}>
        {chains.map(chain => <option key={chain.id} value={chain.id}>{chain.name}</option>)}
      </select></label>
      <label>Receive on network<select disabled={busy || executionPending} value={toChainId} onChange={event => { clearReview(); setToChainId(Number(event.target.value)) }}>
        {chains.map(chain => <option key={chain.id} value={chain.id}>{chain.name}</option>)}
      </select></label>
      <EvmTokenPicker label="Pay token" network={fromChain?.name ?? 'Source network'} token={fromToken}
        tokens={tokens[fromChainId] ?? []} disabled={busy || executionPending}
        onSelect={token => { clearReview(); setFromTokenAddress(token.address) }} />
      <EvmTokenPicker label="Receive token" network={toChain?.name ?? 'Destination network'} token={toToken}
        tokens={tokens[toChainId] ?? []} disabled={busy || executionPending}
        onSelect={token => { clearReview(); setToTokenAddress(token.address) }} />
      {initialPair && (!fromToken || !toToken) && <p className="lifi-pair-warning" role="status">
        Selected pair {initialPair.pay.symbol} → {initialPair.receive.symbol} could not be matched to the verified LI.FI list. Select a listed token for each side; the requested pair was not silently replaced.
      </p>}
      <label>Amount<input disabled={busy || executionPending} inputMode="decimal" autoComplete="off" value={amount} onChange={event => { clearReview(); setAmount(event.target.value) }} placeholder="0.0" /></label>
      <label>Slippage tolerance (%)<input disabled={busy || executionPending} inputMode="decimal" value={slippage} onChange={event => { clearReview(); setSlippage(event.target.value) }} /></label>
      <label className="lifi-wallet-select">Paying wallet<select disabled={busy || executionPending} value={walletId} onChange={event => { clearReview(); setWalletId(event.target.value) }}>
        <option value="">Select EVM wallet</option>
        {wallets.map(wallet => <option key={wallet.id} value={wallet.id}>{wallet.name} · {wallet.address}</option>)}
      </select></label>
    </div>
    {selected?.external && !walletIsOnSource && fromChain && <p role="status">Switch the connected wallet to {fromChain.name}. This form will not switch networks or sign on another chain.</p>}
    {!selected && <div className="lifi-wallet-actions"><button type="button" className="button-secondary" onClick={onOpenWallets}>Connect an EVM wallet</button>
      <LocalWalletSetup compact={wallets.length > 0} onConnect={wallets.length ? undefined : onOpenWallets} onSaved={record => {
        setWalletRecords(rows => [...rows.filter(row => row.id !== record.id), record])
        setWalletId(`local:${record.id}`)
      }} /></div>}
    <button type="button" className="button-primary" disabled={busy || executionPending || (!isAuthenticated && (!onSignIn || authLoading))} onClick={continueReview}>
      {executionPending ? 'Resolve previous route first' : busy ? 'Checking route…'
        : authLoading ? 'Checking sign-in…'
          : !isAuthenticated ? 'Sign in to review route'
          : !selected ? 'Connect EVM wallet'
            : !fromChain || !toChain ? (chainError || 'Loading supported networks…')
              : !fromToken || !toToken ? 'Choose verified tokens'
                : !fromAmount ? 'Enter amount to review'
                  : !walletIsOnSource && fromChain ? `Switch to ${fromChain.name} to review`
                    : 'Review route'}
    </button>
    {selected?.local && !localWalletUnlocked && <div className="lifi-passphrase">
      <label>Unlock PDAO Wallet on this device
        <input type="password" autoComplete="current-password" value={password}
          onChange={event => setPassword(event.target.value)} placeholder="Wallet passphrase" />
      </label>
      <button type="button" className="button-secondary" disabled={busy || !password} onClick={() => void unlockLocalWallet()}>
        {busy ? 'Unlocking…' : 'Unlock once'}
      </button>
      <small>This keeps the signing key in memory until five minutes of inactivity or page close. Each transaction still needs your approval.</small>
    </div>}
    {selected?.local && localWalletUnlocked && <p className="lifi-passphrase" role="status">
      PDAO Wallet is unlocked on this device. Approve each reviewed transaction below.
    </p>}
    {quote && fromToken && toToken && <section className="lifi-route-review" aria-label="Reviewed route">
      <h3>Review before signing</h3>
      <dl>
        <dt>You pay</dt><dd>{humanAmount(quote.estimate.fromAmount, fromToken)} {fromToken.symbol} on {fromChain?.name}</dd>
        <dt>Estimated receive</dt><dd>{humanAmount(quote.estimate.toAmount, toToken)} {toToken.symbol} on {toChain?.name}</dd>
        <dt>Minimum receive</dt><dd>{humanAmount(quote.estimate.toAmountMin, toToken)} {toToken.symbol}</dd>
        <dt>Route</dt><dd>{quote.tool}</dd>
        <dt>Maximum source gas</dt><dd>{sourceGasFee || '—'} {fromChain?.nativeToken.symbol}</dd>
        <dt>Estimated network fees</dt><dd>{quote.estimate.gasCosts?.map(cost => `${cost.amountUSD ? `$${cost.amountUSD}` : `${feeAmount(cost.amount, cost.token)} ${cost.token.symbol}`}`).join(' · ') || 'See maximum source gas'}</dd>
        <dt>Provider fees</dt><dd>{quote.estimate.feeCosts?.map(cost => `${cost.name}: ${cost.amountUSD ? `$${cost.amountUSD}` : `${feeAmount(cost.amount, cost.token)} ${cost.token.symbol}`}`).join(' · ') || 'None listed'}</dd>
      </dl>
      {fromToken.address.toLowerCase() !== ZeroAddress.toLowerCase() && <p>Token approval is limited to the quoted amount and spender.</p>}
      {needsApproval && !approvalHash
        ? <button type="button" className="button-primary" disabled={busy || !walletIsOnSource || (!!selected?.local && !localWalletUnlocked)} onClick={() => void sendApproval()}>{busy ? 'Waiting for wallet…' : `Approve exact ${fromToken.symbol} amount`}</button>
        : !needsApproval && <button type="button" className="button-primary" disabled={busy || !walletIsOnSource || (!!selected?.local && !localWalletUnlocked)} onClick={() => void confirmSwap()}>{busy ? 'Waiting for wallet…' : 'Confirm and sign trade'}</button>}
    </section>}
    {approvalHash && <section className="lifi-route-review" aria-live="polite">
      <h3>Approval submitted</h3><p><code>{approvalHash}</code></p>
      <label>Approval transaction hash<input value={approvalHash} onChange={event => setApprovalHash(event.target.value)} /></label>
      <button type="button" className="button-secondary" disabled={busy || !hashPattern.test(approvalHash)} onClick={() => void inspectApproval()}>Check approval receipt</button>
    </section>}
    {(transactionHash || statusHashInput || executionPending) && <section className="lifi-route-review" aria-live="polite">
      <h3>Route status</h3>
      <label>Source transaction hash<input value={statusHashInput} onChange={event => setStatusHashInput(event.target.value)} placeholder="0x…" /></label>
      <button type="button" className="button-secondary" disabled={busy || !hashPattern.test(statusHashInput)} onClick={() => void inspectStatus()}>
        {isAuthenticated ? 'Refresh delivery status' : 'Sign in to refresh delivery status'}
      </button>
      {status && <p role="status">{status}</p>}
      {transactionHash && fromChain?.metamask.blockExplorerUrls[0] && <a href={`${fromChain.metamask.blockExplorerUrls[0].replace(/\/$/, '')}/tx/${transactionHash}`} target="_blank" rel="noreferrer">View source transaction</a>}
    </section>}
    {status && !transactionHash && <p role="status">{status}</p>}
    <p className="lifi-trust-note">Quotes and verified token lists come from LI.FI. The connected wallet signs the source-chain transaction. Marketplace service lookups and Solana USDC payments are separate from trading.</p>
  </section>
}
