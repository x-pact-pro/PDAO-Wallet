import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApprovedDelegation } from './delegatedTrading'
import type { JupiterReceipt } from './jupiterOrder'
import {
  buildJupiterSwapTransaction,
} from './jupiterBuild'
import { prepareAdaptiveJupiterBuild } from './jupiterBuildFlow'
import {
  createDelegatedTradingClient, delegationScope, validateAgentTradeIntent,
} from './delegatedTrading'
import {
  decodeJupiterTransaction, readJupiterChainStatus, readJupiterIntent, readJupiterSwapMint,
  SOL_MINT,
} from './jupiterOrder'
import { executeJupiterSwap } from './jupiterExecution'
import { pdaoJupiterFeeAccount } from './jupiterPlatformFee'
import { inspectJupiterSwap } from './solanaTransactionSecurity'
import { createJupiterApi } from './jupiterApi'
import { createJupiterTradeRpc } from './jupiterTradeRpc'
import { isWalletSessionUnlocked, signPreparedSolanaTransaction } from './walletVault'
import { CLASSIC_TOKEN_PROGRAM } from './swapMint'
import { executeNextDelegatedTrade } from './delegatedTradeExecutor'

vi.mock('./jupiterBuild', () => ({ buildJupiterSwapTransaction: vi.fn() }))
vi.mock('./jupiterBuildFlow', () => ({ prepareAdaptiveJupiterBuild: vi.fn() }))
vi.mock('./delegatedTrading', () => ({
  createDelegatedTradingClient: vi.fn(), delegationScope: vi.fn(), validateAgentTradeIntent: vi.fn(),
}))
vi.mock('./jupiterOrder', () => ({
  decodeJupiterTransaction: vi.fn(), readJupiterChainStatus: vi.fn(), readJupiterIntent: vi.fn(),
  readJupiterReceipt: vi.fn(), readJupiterSwapMint: vi.fn(), jupiterReceiptKey: 'jupiter-receipt',
  SOL_MINT: 'So11111111111111111111111111111111111111112',
}))
vi.mock('./jupiterExecution', () => ({ executeJupiterSwap: vi.fn() }))
vi.mock('./jupiterPlatformFee', () => ({ pdaoJupiterFeeAccount: vi.fn(), PDAO_JUPITER_FEE_BPS: 50 }))
vi.mock('./solanaTransactionSecurity', () => ({ inspectJupiterSwap: vi.fn() }))
vi.mock('./jupiterApi', () => ({ createJupiterApi: vi.fn() }))
vi.mock('./jupiterTradeRpc', () => ({ createJupiterTradeRpc: vi.fn() }))
vi.mock('./walletVault', () => ({ isWalletSessionUnlocked: vi.fn(), signPreparedSolanaTransaction: vi.fn() }))
vi.mock('./swapMint', () => ({ CLASSIC_TOKEN_PROGRAM: 'classic-token-program' }))

const sourceAccount = 'SourceWallet111111111111111111111111111111'
const outputMint = SOL_MINT
const requestDigest = 'a'.repeat(64)
const mandateDigest = 'b'.repeat(64)
const claim = {
  reference: 'agent-order-1', mandateDigest, requestDigest, claimExpiresAt: Date.now() + 30_000,
  intent: { review: {
    inputUnits: '1000', requestMinOutputUnits: '900', minimumOutputUnits: '900',
    slippageBps: 50, maxNetworkFeeLamports: '20', maxRentLamports: '5',
  } },
}
const mandate = {
  sourceAccount, assetMint: 'USDC111111111111111111111111111111111111111', destination: outputMint,
  minRateNumerator: '1', minRateDenominator: '2', expiresAt: Date.now() + 3_600_000,
}
const approval = { mandate } as ApprovedDelegation
const storageData = new Map<string, string>()
const storage = {
  get length() { return storageData.size },
  key(index: number) { return [...storageData.keys()][index] ?? null },
  getItem(key: string) { return storageData.get(key) ?? null },
  setItem(key: string, value: string) { storageData.set(key, value) },
  removeItem(key: string) { storageData.delete(key) },
  clear() { storageData.clear() },
} satisfies Storage
const client = {
  next: vi.fn(), status: vi.fn(), begin: vi.fn(),
}
const connection = { rpc: 'fixture-rpc' }
const order = {
  payer: sourceAccount, platformFeeBps: 50, feeMint: outputMint, inputAmount: 1000n,
  minimumOutput: 900n, slippageBps: 50, maxSignatureFee: 2n, maxPriorityFee: 3n,
  transactionBase64: 'unsigned-transaction', expiresAt: Date.now() + 20_000,
  lastValidBlockHeight: '500', requestId: 'jup-request-1',
}
const inspection = { maxNetworkFee: 5n, maxAccountRent: 0n, messageHash: 'message-hash' }

function arrange(status: 'active' | 'revoked' = 'active') {
  vi.mocked(createDelegatedTradingClient).mockReturnValue(client as never)
  vi.mocked(delegationScope).mockReturnValue({ mandateDigest } as never)
  vi.mocked(validateAgentTradeIntent).mockReturnValue({ reference: claim.reference, requestDigest } as never)
  client.next.mockResolvedValue(claim)
  client.status.mockResolvedValue({ state: status, executable: status === 'active' })
  client.begin.mockResolvedValue({ reference: claim.reference, replay: false })
  vi.mocked(createJupiterApi).mockReturnValue({ getBuild: vi.fn() } as never)
  vi.mocked(createJupiterTradeRpc).mockReturnValue({ connection: vi.fn(() => connection) } as never)
  vi.mocked(readJupiterSwapMint).mockResolvedValue({ program: CLASSIC_TOKEN_PROGRAM } as never)
  vi.mocked(pdaoJupiterFeeAccount).mockResolvedValue({ address: 'fee-account' } as never)
  vi.mocked(prepareAdaptiveJupiterBuild).mockResolvedValue({
    slippageBps: 50, providerBody: {}, requestedAt: Date.now(),
  } as never)
  vi.mocked(buildJupiterSwapTransaction).mockResolvedValue({} as never)
  vi.mocked(readJupiterIntent).mockReturnValue(order as never)
  vi.mocked(decodeJupiterTransaction).mockReturnValue({} as never)
  vi.mocked(inspectJupiterSwap).mockResolvedValue(inspection as never)
  vi.mocked(executeJupiterSwap).mockImplementation(async options => {
    await options.beforeSign?.()
    const signature = await options.sign({} as never)
    const receipt = {
      signature, blockhash: 'recent-blockhash', lastValidBlockHeight: '500',
      messageHash: inspection.messageHash, priceReview: {} as never,
    } as unknown as JupiterReceipt
    options.storage.setItem('jupiter-receipt', JSON.stringify(receipt))
    options.onReceipt(receipt)
    return { detail: {} as never } as never
  })
  vi.mocked(readJupiterChainStatus).mockResolvedValue('finalized')
  vi.mocked(isWalletSessionUnlocked).mockReturnValue(true)
  vi.mocked(signPreparedSolanaTransaction).mockResolvedValue('signed-transaction-signature')
}

beforeEach(() => {
  vi.clearAllMocks()
  storage.clear()
  arrange()
})

const wallet = { id: 'dedicated-wallet', solanaAddress: sourceAccount } as never
const run = () => executeNextDelegatedTrade({
  approval, sourceWallet: wallet, installationId: 'browser_installation_1234',
  signal: new AbortController().signal, storage,
})

describe('local delegated trade executor', () => {
  it('does not claim an order when the dedicated wallet is locked', async () => {
    vi.mocked(isWalletSessionUnlocked).mockReturnValue(false)
    await expect(run()).rejects.toThrow('Unlock the dedicated trading wallet')
    expect(client.next).not.toHaveBeenCalled()
    expect(signPreparedSolanaTransaction).not.toHaveBeenCalled()
  })

  it('rejects a fresh quote below the agent-reviewed minimum before beginning or signing', async () => {
    vi.mocked(readJupiterIntent).mockReturnValue({ ...order, minimumOutput: 899n } as never)
    await expect(run()).rejects.toThrow('fresh Jupiter quote does not satisfy')
    expect(client.begin).not.toHaveBeenCalled()
    expect(executeJupiterSwap).not.toHaveBeenCalled()
    expect(signPreparedSolanaTransaction).not.toHaveBeenCalled()
  })

  it('stops when the mandate is revoked before signing the inspected transaction', async () => {
    client.status.mockResolvedValue({ state: 'revoked', executable: false })
    await expect(run()).rejects.toThrow('mandate is no longer active')
    expect(client.begin).not.toHaveBeenCalled()
    expect(executeJupiterSwap).not.toHaveBeenCalled()
    expect(signPreparedSolanaTransaction).not.toHaveBeenCalled()
  })

  it('moves to the signing boundary before local signing and saves the receipt', async () => {
    const orderLog: string[] = []
    client.begin.mockImplementation(async () => { orderLog.push('begin'); return { replay: false } })
    vi.mocked(signPreparedSolanaTransaction).mockImplementation(async () => { orderLog.push('sign'); return 'signed-transaction-signature' })
    const result = await run()
    expect(orderLog).toEqual(['begin', 'sign'])
    expect(result).toMatchObject({ state: 'finalized', reference: claim.reference, signature: 'signed-transaction-signature' })
    expect(storage.getItem(`pdao-local-agent-trade:${encodeURIComponent(mandateDigest)}:${claim.reference}`)).toContain('recent-blockhash')
    expect(storage.getItem(`pdao-local-agent-trade:${encodeURIComponent(mandateDigest)}:${claim.reference}:result`)).toContain('finalized')
  })
})
