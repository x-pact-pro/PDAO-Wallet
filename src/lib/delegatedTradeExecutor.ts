import { buildJupiterSwapTransaction } from './jupiterBuild'
import { prepareAdaptiveJupiterBuild } from './jupiterBuildFlow'
import { createDelegatedTradingClient, delegationScope, validateAgentTradeIntent, type ApprovedDelegation } from './delegatedTrading'
import { decodeJupiterTransaction, readJupiterChainStatus, readJupiterIntent, readJupiterReceipt, readJupiterSwapMint, SOL_MINT, type JupiterChainState, type JupiterReceipt } from './jupiterOrder'
import { executeJupiterSwap } from './jupiterExecution'
import { pdaoJupiterFeeAccount, PDAO_JUPITER_FEE_BPS } from './jupiterPlatformFee'
import { inspectJupiterSwap } from './solanaTransactionSecurity'
import { createJupiterApi } from './jupiterApi'
import { createJupiterTradeRpc } from './jupiterTradeRpc'
import { isWalletSessionUnlocked, signPreparedSolanaTransaction, type WalletRecord } from './walletVault'
import { jupiterReceiptKey, type SwapSelection } from './jupiterOrder'
import { CLASSIC_TOKEN_PROGRAM } from './swapMint'

export type LocalTradeExecutionResult = Readonly<{
  state: 'empty' | 'finalized' | 'failed' | 'expired' | 'unknown'
  reference?: string
  mandateDigest?: string
  signature?: string
  detail?: string
  chainState?: JupiterChainState
  receipt?: JupiterReceipt
}>

/** Restore the most recent locally saved signature without trusting storage as chain evidence. */
export function readLatestLocalTradeExecution(mandate: ApprovedDelegation['mandate'], storage?: Storage): LocalTradeExecutionResult | undefined {
  try {
    const source = storage ?? globalThis.localStorage
    const mandateDigest = delegationScope(mandate).mandateDigest
    const prefix = `pdao-local-agent-trade:${encodeURIComponent(mandateDigest)}:`
    const results: Array<{ state: Exclude<LocalTradeExecutionResult['state'], 'empty'>; reference: string; requestDigest: string; signature: string; asOf: number }> = []
    for (let index = 0; index < source.length; index++) {
      const key = source.key(index)
      if (!key?.startsWith(prefix) || !key.endsWith(':result')) continue
      const reference = key.slice(prefix.length, -':result'.length)
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(reference)) continue
      const raw = source.getItem(key)
      if (!raw || raw.length > 2_048) continue
      const row = JSON.parse(raw) as Record<string, unknown>
      if (row.mandateDigest !== mandateDigest || row.reference !== reference ||
          !/^[a-f0-9]{64}$/.test(String(row.requestDigest)) ||
          !['finalized', 'failed', 'expired', 'unknown'].includes(String(row.state)) ||
          typeof row.signature !== 'string' || !Number.isSafeInteger(row.asOf) || (row.asOf as number) < 0) continue
      const receipt = readJupiterReceipt({ getItem: candidate => candidate === jupiterReceiptKey ? source.getItem(`${prefix}${reference}`) : null })
      if (!receipt || receipt.signature !== row.signature) continue
      results.push({ state: row.state as Exclude<LocalTradeExecutionResult['state'], 'empty'>,
        reference, requestDigest: row.requestDigest as string, signature: row.signature, asOf: row.asOf as number })
    }
    results.sort((a, b) => b.asOf - a.asOf)
    const latest = results[0]
    if (!latest) return undefined
    const receipt = readJupiterReceipt({ getItem: candidate => candidate === jupiterReceiptKey
      ? source.getItem(`${prefix}${latest.reference}`) : null })
    if (!receipt || receipt.signature !== latest.signature) return undefined
    return Object.freeze({ state: latest.state, reference: latest.reference, mandateDigest, signature: latest.signature,
      detail: 'Saved local signature. Check its current Solana status before relying on the saved result.', receipt })
  } catch {
    return undefined
  }
}

function reviewUnits(review: Readonly<Record<string, unknown>>, key: string): bigint {
  const value = review[key]
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value)) throw new Error('The agent trade review is invalid.')
  return BigInt(value)
}

function sameAddress(address: string, expected: string) {
  return address === expected
}

function wait(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const timer = setTimeout(done, milliseconds)
    function done() { signal.removeEventListener('abort', abort); resolve() }
    function abort() { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
  })
}

/** Process one signed agent request. The wallet key never leaves the local encrypted vault. */
export async function executeNextDelegatedTrade(input: {
  approval: ApprovedDelegation
  sourceWallet: WalletRecord
  installationId: string
  signal: AbortSignal
  storage?: Storage
  client?: ReturnType<typeof createDelegatedTradingClient>
  onReceipt?: (receipt: JupiterReceipt) => void
}): Promise<LocalTradeExecutionResult> {
  const { approval, sourceWallet, installationId, signal, onReceipt } = input
  const storage = input.storage ?? globalThis.localStorage
  const mandate = approval.mandate
  if (!sourceWallet.solanaAddress || !sameAddress(sourceWallet.solanaAddress, mandate.sourceAccount) ||
      !isWalletSessionUnlocked(sourceWallet.id)) {
    throw new Error('Unlock the dedicated trading wallet on this device to run its local executor.')
  }
  const client = input.client ?? createDelegatedTradingClient()
  const claimed = await client.next(approval, installationId, signal)
  if (!claimed) return Object.freeze({ state: 'empty' })
  if (claimed.claimExpiresAt <= Date.now()) throw new Error('The agent trade reservation expired before execution.')

  const verified = validateAgentTradeIntent(claimed.intent, mandate)
  const review = claimed.intent.review
  const inputUnits = reviewUnits(review, 'inputUnits')
  const requestedMinimum = review.requestMinOutputUnits === undefined
    ? reviewUnits(review, 'minimumOutputUnits') : reviewUnits(review, 'requestMinOutputUnits')
  const inputMint = mandate.assetMint
  const outputMint = mandate.destination
  const connectionConfig = globalThis.window?.PDAO_CONFIG?.walletApi
  const api = createJupiterApi(undefined, connectionConfig, true)
  const rpc = createJupiterTradeRpc(undefined, connectionConfig, true, true)
  // The reservation claim lasts 30 seconds and `begin` checks its expiry
  // server-side. Keep a wider execution budget so the user can approve the
  // wallet prompt and the local executor can recover the signature receipt.
  const signalBound = AbortSignal.any([signal, AbortSignal.timeout(180_000)])
  const connection = rpc.connection(signalBound)

  const [inputToken, outputToken] = await Promise.all([
    inputMint === SOL_MINT ? undefined : readJupiterSwapMint(connection, inputMint),
    outputMint === SOL_MINT ? undefined : readJupiterSwapMint(connection, outputMint),
  ])
  signalBound.throwIfAborted()
  const feeTokenProgram = outputMint === SOL_MINT ? CLASSIC_TOKEN_PROGRAM : outputToken!.program
  const feeAccount = await pdaoJupiterFeeAccount(outputMint, feeTokenProgram)
  const requestedSlippage = review.slippageBps
  const mode = typeof requestedSlippage === 'number' ? 'manual' as const : 'auto' as const
  const prepared = await prepareAdaptiveJupiterBuild({
    api, signal: signalBound, inputMint, outputMint, units: inputUnits.toString(), payer: mandate.sourceAccount,
    feeAccount: feeAccount.address, mode, manualSlippageBps: typeof requestedSlippage === 'number' ? requestedSlippage : 0,
  })
  const selection: SwapSelection = {
    payer: mandate.sourceAccount, inputMint, outputMint, inputAmount: inputUnits,
    slippageBps: prepared.slippageBps, inputToken, outputToken,
    inputLabel: inputMint === SOL_MINT ? 'SOL' : 'USDC', outputLabel: outputMint === SOL_MINT ? 'SOL' : 'USDC',
  }
  const providerBuild = prepared.providerBody
  const body = await buildJupiterSwapTransaction(providerBuild, selection, connection)
  const order = readJupiterIntent(body, selection, prepared.requestedAt)
  if (order.payer !== mandate.sourceAccount || order.platformFeeBps !== PDAO_JUPITER_FEE_BPS ||
      order.feeMint !== outputMint || order.inputAmount !== inputUnits || order.minimumOutput < requestedMinimum ||
      order.slippageBps > (typeof requestedSlippage === 'number' ? requestedSlippage : 100) ||
      order.maxSignatureFee + order.maxPriorityFee > reviewUnits(review, 'maxNetworkFeeLamports') ||
      order.minimumOutput * BigInt(mandate.minRateDenominator) < order.inputAmount * BigInt(mandate.minRateNumerator)) {
    throw new Error('The fresh Jupiter quote does not satisfy the agent review and signed trading limits.')
  }
  const transaction = decodeJupiterTransaction(order.transactionBase64)
  const inspection = await inspectJupiterSwap({ connection, transaction, intent: order })
  if (inspection.maxNetworkFee > reviewUnits(review, 'maxNetworkFeeLamports') ||
      inspection.maxAccountRent > reviewUnits(review, 'maxRentLamports')) {
    throw new Error('The inspected network fee or account setup cost exceeds the agent-reviewed maximum.')
  }

  const latestStatus = await client.status(approval, signalBound)
  if (latestStatus === 'not-found' || latestStatus.state !== 'active') {
    throw new Error('This trading mandate is no longer active. No transaction was signed.')
  }
  const scopedKey = `pdao-local-agent-trade:${encodeURIComponent(delegationScope(mandate).mandateDigest)}:${claimed.reference}`
  let receipt: JupiterReceipt | undefined
  const scopedStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
    getItem: key => key === jupiterReceiptKey ? storage.getItem(scopedKey) : storage.getItem(key),
    setItem: (key, value) => storage.setItem(key === jupiterReceiptKey ? scopedKey : key, value),
    removeItem: key => storage.removeItem(key === jupiterReceiptKey ? scopedKey : key),
  }
  const result = await executeJupiterSwap({
    order, inspection, connection, storage: scopedStorage,
    assertCurrent() {
      signalBound.throwIfAborted()
      if (!isWalletSessionUnlocked(sourceWallet.id)) throw new Error('The dedicated trading wallet locked. No new transaction was signed.')
      if (Date.now() >= mandate.expiresAt || Date.now() >= claimed.claimExpiresAt) throw new Error('The mandate or order reservation expired.')
    },
    async reinspect(freshTransaction) {
      const state = await client.status(approval, signalBound)
      if (state === 'not-found' || state.state !== 'active') throw new Error('The mandate is no longer active. No transaction was signed.')
      return inspectJupiterSwap({ connection, transaction: freshTransaction, intent: order })
    },
    beforeSign: async () => { await client.begin(approval, claimed, installationId, signalBound) },
    async sign(preparedTransaction) {
      return signPreparedSolanaTransaction(sourceWallet, undefined, preparedTransaction, mandate.sourceAccount)
    },
    onReceipt(value) {
      receipt = value
      storage.setItem(`${scopedKey}:result`, JSON.stringify({ state: 'unknown', reference: verified.reference,
        requestDigest: claimed.requestDigest, mandateDigest: claimed.mandateDigest, signature: value.signature, asOf: Date.now() }))
      onReceipt?.(value)
    },
  })
  if (!receipt) throw new Error('The transaction receipt could not be saved locally.')
  const deadline = Date.now() + 180_000
  let chainState: JupiterChainState = 'pending'
  while (Date.now() < deadline && !signalBound.aborted) {
    chainState = await readJupiterChainStatus(connection, receipt)
    if (chainState === 'finalized' || chainState === 'failed' || chainState === 'expired' || chainState === 'unavailable') break
    await wait(4_000, signalBound)
  }
  const state = chainState === 'finalized' ? 'finalized' : chainState === 'failed' ? 'failed' : chainState === 'expired' ? 'expired' : 'unknown'
  const detail = state === 'finalized' ? result.detail : state === 'failed'
    ? 'The signed swap failed on Solana. No retry was sent.' : state === 'expired'
      ? 'The signed swap expired without a finalized receipt. No retry was sent.'
      : 'Solana has not confirmed the signed swap. The executor stopped to avoid a duplicate.'
  const mandateDigest = delegationScope(mandate).mandateDigest
  const localResult = Object.freeze({ state, reference: verified.reference, mandateDigest, signature: receipt.signature, detail, chainState, receipt })
  storage.setItem(`${scopedKey}:result`, JSON.stringify({ state, reference: verified.reference,
    requestDigest: claimed.requestDigest, mandateDigest: claimed.mandateDigest, signature: receipt.signature, asOf: Date.now() }))
  return localResult
}
