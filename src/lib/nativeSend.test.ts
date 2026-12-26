import { PublicKey, SystemInstruction, SystemProgram, Transaction, type Blockhash } from '@solana/web3.js'
import { ed25519 } from '@noble/curves/ed25519'
import bs58 from 'bs58'
import { Transaction as EthereumTransaction, Wallet } from 'ethers'
import { describe, expect, it, vi } from 'vitest'
import type { ConnectedExternalWallet } from './externalWallets'
import {
  checkNativeWallet, clearNativePending, createNativeRpc, nativeIntent, observeNativeTransfer, persistNativeObservation, prepareNativeReview,
  ARC_USDC_ADDRESS, nativeAmountLabel, nativeFeeLabel, nativeMaximumDebitLabel, parseNativeSendDraft,
  readNativePending, recordWalletHandoff, reviewedEvmReference, reviewedEvmTransfer, sameNativeIntent,
  submitNativeTransfer, supportsNativeSend, type NativePendingStorage, type NativeReview,
} from './nativeSend'

const testSeed = new Uint8Array(32).fill(7)
const solSender = bs58.encode(ed25519.getPublicKey(testSeed))
const solRecipient = 'So11111111111111111111111111111111111111112'
const blockhash = 'SysvarRent111111111111111111111111111111111'
const message = new Transaction({ feePayer: new PublicKey(solSender), recentBlockhash: blockhash as Blockhash })
  .add(SystemProgram.transfer({ fromPubkey: new PublicKey(solSender), toPubkey: new PublicKey(solRecipient), lamports: 9007199254740993n })).serializeMessage()
const originalSignature = ed25519.sign(message, testSeed)
const signature = bs58.encode(originalSignature)
const payerBefore = 9007199254745993n + 5100n
const archived = { slot: 50, version: 'legacy', transaction: [Buffer.from([1, ...originalSignature, ...message]).toString('base64'), 'base64'],
  meta: { fee: 5100, err: null, preBalances: [payerBefore, 21, 1], postBalances: [5000, 9007199254741014n, 1] } }
const evmSender = `0x${'11'.repeat(20)}`
const evmRecipient = `0x${'22'.repeat(20)}`
const hash = `0x${'aa'.repeat(32)}`
const replacementHash = `0x${'bb'.repeat(32)}`
const blockHash = `0x${'33'.repeat(32)}`
const localSigner = (reference: string) => vi.fn(async () => ({ wire: 'test-fixture-wire', reference }))
const context = (value: unknown) => ({ context: { slot: 51 }, value })
const exactBalance = (digits: string) => new Response(`{"jsonrpc":"2.0","id":1,"result":{"context":{"slot":51},"value":${digits}}}`)

function storage(): NativePendingStorage {
  const values = new Map<string, string>()
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value) }, removeItem: key => { values.delete(key) } }
}

function fixtures(results: Record<string, unknown> = {}, network: 'ethereum' | 'base' | 'arbitrum' | 'robinhood' | 'arc' = 'ethereum') {
  const entries = {
    getGenesisHash: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    getLatestBlockhash: context({ blockhash, lastValidBlockHeight: 150 }), getFeeForMessage: context(5000),
    getBalance: () => exactBalance('9007199254745993'), isBlockhashValid: context(true), getBlockHeight: 149,
    sendTransaction: signature, getSignatureStatuses: context([null]), getTransaction: null,
    eth_chainId: '0x1', eth_estimateGas: '0x5209', eth_gasPrice: '0x1', eth_getBalance: '0x1000000000000000000',
    eth_getTransactionCount: '0x7', eth_sendRawTransaction: hash, eth_getTransactionByHash: null, eth_getTransactionReceipt: null,
    eth_getBlockByNumber: { hash: blockHash, number: '0x34', baseFeePerGas: '0x3b9aca00', transactions: [hash, replacementHash] },
    eth_maxPriorityFeePerGas: '0x3b9aca00',
    eth_call: `0x${(1_000_000_000_000_000_000n).toString(16).padStart(64, '0')}`,
    ...results,
  } as Record<string, unknown>
  const request = vi.fn<typeof fetch>(async (endpoint, init) => {
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: unknown[] }
    if (!Object.hasOwn(entries, method)) throw new Error(`Unexpected fixture RPC: ${method}`)
    const fixture = entries[method]
    const result = typeof fixture === 'function' ? await fixture(params, String(endpoint)) : fixture
    if (result instanceof Response) return result
    const json = JSON.stringify({ jsonrpc: '2.0', id: 1, result }, (_, value) => typeof value === 'bigint' ? `u64:${value}` : value)
    return new Response(json.replace(/"u64:(\d+)"/g, '$1'))
  })
  const rpc = createNativeRpc({
    solana: ['https://sol.invalid', 'https://backup-sol.invalid'],
    evm: network === 'ethereum' ? ['https://eth.invalid', 'https://backup-eth.invalid'] : [],
    evmByNetwork: network === 'ethereum' ? undefined : { [network]: [`https://${network}.invalid`] },
  }, request)
  function calls(method: string) {
    return request.mock.calls.map(([endpoint, init]) => ({ endpoint: String(endpoint), ...JSON.parse(String(init?.body)) })).filter(call => call.method === method)
  }
  return { entries, rpc, calls }
}

const solIntent = (amount = '9007199.254740993') => nativeIntent('sol', 'solana', solSender, solRecipient, amount)
const evmIntent = (amount = '0.1', data?: string) => nativeIntent('evm', 'evm', evmSender, evmRecipient, amount, undefined, data)
const evmTransaction = (reference = hash) => ({ hash: reference, from: evmSender, to: evmRecipient, value: '0x16345785d8a0000', nonce: '0x7', input: '0x', chainId: '0x1' })
const receipt = (reference = hash, status = '0x1') => ({ transactionHash: reference, blockHash, blockNumber: '0x34', transactionIndex: reference === hash ? '0x0' : '0x1', status, gasUsed: '0x5208', effectiveGasPrice: '0x1' })

function submission(rpc: ReturnType<typeof fixtures>['rpc'], review: NativeReview, reference = hash) {
  return { rpc, review, storage: storage(), sign: localSigner(reference), assertCurrent: vi.fn(async () => {}), onPending: vi.fn() }
}

describe('native send review', () => {
  it('accepts only a chain-bound recipient and a positive exact native amount in a Wallet fragment', () => {
    const sol = `#wallet?network=solana&to=${solRecipient}&amount=`
    const eth = `#wallet?network=ethereum&to=${evmRecipient}&amount=`
    const base = `#wallet?network=base&to=${evmRecipient}&amount=`
    const arc = `#wallet?network=arc&to=${evmRecipient}&amount=`
    expect(parseNativeSendDraft(sol + '0.000000001')).toEqual({ network: 'solana', to: solRecipient, amount: '0.000000001' })
    expect(parseNativeSendDraft(eth + '0.000000000000000001')).toEqual({ network: 'ethereum', to: evmRecipient, amount: '0.000000000000000001' })
    expect(parseNativeSendDraft(base + '0.000000000000000001')).toEqual({ network: 'base', to: evmRecipient, amount: '0.000000000000000001' })
    expect(parseNativeSendDraft(arc + '0.000000000000000001')).toEqual({ network: 'arc', to: evmRecipient, amount: '0.000000000000000001' })
    expect(parseNativeSendDraft(arc + '0.0000000000000000001')).toBeNull()
    expect(parseNativeSendDraft(eth.replace('ethereum', 'arbitrum') + '1')).toEqual({ network: 'arbitrum', to: evmRecipient, amount: '1' })
    for (const hash of [
      '#wallet', '#wallet?', sol.replace('#wallet', '#trade') + '1',
      ...['0', '-1', '01', '0.0000000001', '1e2', '1%0A', '+1', '18446744073.709551616'].map(amount => sol + amount),
      eth + '0.0000000000000000001', eth + '9'.repeat(80), sol + '1'.repeat(512),
      sol + '1&amount=2', sol + '1&network=solana', sol + '1&to=' + solRecipient, sol + '1&submit=true',
      sol + '1&', sol.replace('&to=', '&&to=') + '1', '#wallet?network=ethereum&amount=1',
      eth.replace(evmRecipient, solRecipient) + '1', sol.replace(solRecipient, evmRecipient) + '1', eth.replace('ethereum', 'optimism') + '1',
    ]) {
      expect(parseNativeSendDraft(hash)).toBeNull()
    }
  })
  it('decodes real Solana envelopes and serializes the reviewed lamports without rounding', async () => {
    const { rpc, calls } = fixtures()
    const review = await prepareNativeReview(rpc, solIntent())
    expect(review).toMatchObject({ feeUnits: 5000n, lastValidBlockHeight: 150, blockhash })
    if (review.chain !== 'solana') throw new Error('Expected Solana review')
    const wire = Uint8Array.from(atob(review.preparedBase64), char => char.charCodeAt(0))
    const tx = Transaction.from(wire)
    const transfer = SystemInstruction.decodeTransfer(tx.instructions[0])
    expect(tx.signature).toBeNull()
    expect(tx.recentBlockhash).toBe(blockhash)
    expect(transfer.lamports).toBe(9007199254740993n)
    expect(transfer.toPubkey.toBase58()).toBe(solRecipient)
    expect(calls('getFeeForMessage')[0].params[0]).toBe(btoa(String.fromCharCode(...tx.serializeMessage())))
  })

  it('fails a balance one lamport short even beyond the safe integer limit', async () => {
    const { rpc } = fixtures({ getBalance: () => exactBalance('9007199254745992') })
    await expect(prepareNativeReview(rpc, solIntent())).rejects.toThrow('wallet balance')
  })

  it.each([
    { getGenesisHash: blockhash },
    { getLatestBlockhash: { blockhash, lastValidBlockHeight: 150 } }, { getBalance: 10_000 },
    { getFeeForMessage: context(null) }, { getBalance: () => exactBalance('9007199254745993.1') },
    { getBalance: () => exactBalance('9007199254745993.0') }, { getBalance: () => exactBalance('9e18') },
    { getBalance: () => exactBalance('18446744073709551616') },
    { getLatestBlockhash: context({ blockhash, lastValidBlockHeight: -1 }) },
  ])('rejects malformed Solana RPC data (%o)', async overrides => {
    await expect(prepareNativeReview(fixtures(overrides).rpc, solIntent())).rejects.toThrow()
  })

  it('validates decimal syntax and chain-specific bounds', () => {
    expect(solIntent('18446744073.709551615').units).toBe((1n << 64n) - 1n)
    expect(evmIntent('0.000000000000000001').units).toBe(1n)
    for (const input of ['1e-9', '0', '-1', '1.', '0.0000000001', '18446744073.709551616']) expect(() => solIntent(input)).toThrow()
    expect(() => evmIntent((1n << 256n).toString())).toThrow()
    expect(nativeAmountLabel('solana', 1n)).toBe('0.000000001 SOL (1 lamport)')
    expect(nativeAmountLabel('evm', 25201n)).toBe('0.000000000000025201 ETH (25201 wei)')
    expect(nativeAmountLabel('evm', 1n, 'arc')).toBe('0.000000000000000001 USDC (1 USDC base units)')
  })

  it('derives the local ETH hash only from a signature covering the reviewed chain, transfer, gas and nonce', async () => {
    const wallet = Wallet.createRandom()
    const intent = nativeIntent('local', 'evm', wallet.address, evmRecipient, '0.000000000000000001')
    const review = await prepareNativeReview(fixtures().rpc, intent)
    if (review.chain !== 'evm') throw new Error('expected ETH')
    if (review.fee.type !== 0) throw new Error('expected a legacy fee review')
    const tx = { chainId: 1, type: 0, to: intent.to, nonce: review.nonce, value: 1n, gasPrice: review.fee.gasPrice, gasLimit: review.gas }
    expect(reviewedEvmReference(review, await wallet.signTransaction(tx))).toMatch(/^0x[\da-f]{64}$/)
    for (const change of [{ chainId: 2 }, { to: evmSender }, { value: 2n }, { gasPrice: 3n }, { nonce: 25 }, { data: '0xaa' }]) {
      const wire = await wallet.signTransaction({ ...tx, ...change })
      expect(() => reviewedEvmReference(review, wire)).toThrow('does not match')
    }
  })

  it.each([
    ['base', '0x2105', 8453],
    ['arbitrum', '0xa4b1', 42161],
    ['robinhood', '0x1237', 4663],
  ] as const)('reviews, signs and recovers an ETH transfer on %s with its own chain identity', async (network, chainId, chainNumber) => {
    const { rpc, calls } = fixtures({ eth_chainId: chainId }, network)
    const wallet = Wallet.createRandom()
    const intent = nativeIntent(`local-${network}`, 'evm', wallet.address, evmRecipient, '0.1', network)
    const review = await prepareNativeReview(rpc, intent)
    if (review.chain !== 'evm') throw new Error('expected EVM review')
    expect(review.intent.network).toBe(network)
    expect(reviewedEvmTransfer(review).chainId).toBe(chainId)
    if (review.fee.type !== 0) throw new Error('expected a legacy fee review')
    const signed = await wallet.signTransaction({
      chainId: chainNumber, type: 0, to: intent.to, nonce: review.nonce, value: intent.units,
      gasPrice: review.fee.gasPrice, gasLimit: review.gas,
    })
    expect(() => reviewedEvmReference(review, signed)).not.toThrow()
    expect(calls('eth_chainId').every(call => call.params.length === 0)).toBe(true)
  })

  it.each([
    ['base', '0x2105'],
    ['arbitrum', '0xa4b1'],
    ['robinhood', '0x1237'],
  ] as const)('submits a locally signed %s transfer only through its matching RPC', async (network, chainId) => {
    const { rpc, calls } = fixtures({ eth_chainId: chainId }, network)
    const intent = nativeIntent(`local-${network}`, 'evm', evmSender, evmRecipient, '0.1', network)
    const review = await prepareNativeReview(rpc, intent)
    const options = submission(rpc, review)
    const pending = await submitNativeTransfer(options)
    expect(pending.network).toBe(network)
    expect(calls('eth_sendRawTransaction')).toHaveLength(1)
    expect(calls('eth_sendRawTransaction')[0].endpoint).toBe(`https://${network}.invalid`)
  })

  it('reviews Arc with type-2 fees, enforces its fee floor, and verifies the signed fee fields', async () => {
    const { rpc, calls } = fixtures({
      eth_chainId: '0x13b2', eth_gasPrice: '0x2', eth_maxPriorityFeePerGas: '0x3b9aca00',
      eth_getBlockByNumber: { hash: blockHash, number: '0x34', baseFeePerGas: '0x3b9aca00' },
    }, 'arc')
    const wallet = Wallet.createRandom()
    const intent = nativeIntent('local-arc', 'evm', wallet.address, evmRecipient, '0.1', 'arc')
    const review = await prepareNativeReview(rpc, intent)
    if (review.chain !== 'evm' || review.fee.type !== 2) throw new Error('expected Arc EIP-1559 review')
    expect(review.fee.maxFeePerGas).toBe(20_000_000_000n)
    expect(review.fee.maxPriorityFeePerGas).toBe(1_000_000_000n)
    expect(review.feeUnits).toBe(review.gas * 20_000_000_000n)
    expect(intent.units).toBe(100_000_000_000_000_000n)
    expect(reviewedEvmTransfer(review)).toMatchObject({
      chainId: '0x13b2', to: ARC_USDC_ADDRESS, value: '0x0', type: '0x2',
      maxFeePerGas: '0x4a817c800', maxPriorityFeePerGas: '0x3b9aca00',
    })
    expect(reviewedEvmTransfer(review)).not.toHaveProperty('gasPrice')
    expect(reviewedEvmTransfer(review).data).toBe(
      `0xa9059cbb${evmRecipient.slice(2).toLowerCase().padStart(64, '0')}${intent.units.toString(16).padStart(64, '0')}`,
    )
    expect(nativeAmountLabel('evm', intent.units, 'arc')).toContain('0.1 USDC')
    expect(nativeFeeLabel('evm', review.feeUnits, 'arc')).toContain('0.00050404 USDC')
    expect(nativeMaximumDebitLabel(review)).toContain('0.10050404 USDC')
    const signed = await wallet.signTransaction({
      chainId: 5042, type: 2, to: ARC_USDC_ADDRESS, nonce: review.nonce, value: 0n,
      data: reviewedEvmTransfer(review).data, gasLimit: review.gas,
      maxFeePerGas: review.fee.maxFeePerGas, maxPriorityFeePerGas: review.fee.maxPriorityFeePerGas,
    })
    expect(() => reviewedEvmReference(review, signed)).not.toThrow()
    const changedFee = await wallet.signTransaction({
      chainId: 5042, type: 2, to: ARC_USDC_ADDRESS, nonce: review.nonce, value: 0n,
      data: reviewedEvmTransfer(review).data, gasLimit: review.gas,
      maxFeePerGas: review.fee.maxFeePerGas, maxPriorityFeePerGas: review.fee.maxPriorityFeePerGas + 1n,
    })
    expect(() => reviewedEvmReference(review, changedFee)).toThrow('fee')
    expect(calls('eth_getBlockByNumber')[0].params).toEqual(['latest', false])
    expect(calls('eth_maxPriorityFeePerGas')[0].params).toEqual([])
  })

  it('compares normalized intent including account ID, chain, amount and recipient', () => {
    const reviewed = evmIntent()
    expect(sameNativeIntent(reviewed, evmIntent('0.100'))).toBe(true)
    for (const changed of [evmIntent('0.2'), solIntent(), { ...reviewed, accountId: 'new' }, { ...reviewed, to: evmSender }, { ...reviewed, from: evmRecipient }]) {
      expect(sameNativeIntent(reviewed, changed)).toBe(false)
    }
  })

  it('reviews zero-value EVM contract calls and binds the signed bytes to the review', async () => {
    const data = '0x12345678deadbeef'
    const { rpc, calls } = fixtures()
    const wallet = new Wallet(`0x${'01'.repeat(32)}`)
    const intent = nativeIntent('evm', 'evm', wallet.address, evmRecipient, '0', undefined, data)
    const review = await prepareNativeReview(rpc, intent)
    expect(review.chain).toBe('evm')
    expect(review.intent.data).toBe(data)
    expect(calls('eth_estimateGas')[0].params[0]).toMatchObject({ from: wallet.address, to: evmRecipient, value: '0x0', data })
    const transfer = reviewedEvmTransfer(review as Extract<NativeReview, { chain: 'evm' }>)
    const feeFields = review.chain !== 'evm' ? { type: 0 as const, gasPrice: 1n }
      : review.fee.type === 2
        ? { type: 2 as const, maxFeePerGas: review.fee.maxFeePerGas, maxPriorityFeePerGas: review.fee.maxPriorityFeePerGas }
        : { type: 0 as const, gasPrice: review.fee.gasPrice }
    const signed = await wallet.signTransaction({
      chainId: 1, ...feeFields, to: evmRecipient, nonce: review.chain === 'evm' ? review.nonce : 0,
      value: 0n, data, gasLimit: review.chain === 'evm' ? review.gas : 0n,
    })
    const parsed = EthereumTransaction.from(signed)
    expect(parsed.from?.toLowerCase()).toBe(wallet.address.toLowerCase())
    expect(parsed.to?.toLowerCase()).toBe(evmRecipient.toLowerCase())
    expect(parsed.data).toBe(data)
    expect(parsed.value).toBe(0n)
    expect(parsed.chainId).toBe(1n)
    expect(parsed.nonce).toBe(review.chain === 'evm' ? review.nonce : -1)
    expect(parsed.gasLimit).toBe(review.chain === 'evm' ? review.gas : -1n)
    expect(parsed.type).toBe(review.chain === 'evm' ? review.fee.type : -1)
    expect(() => reviewedEvmReference(review as Extract<NativeReview, { chain: 'evm' }>, signed)).not.toThrow()
    expect(transfer.data).toBe(data)
    expect(sameNativeIntent(intent, evmIntent('0', '0x12345678'))).toBe(false)
  })

  it('rejects non-mainnet Ethereum endpoints and unsafe nonces before review', async () => {
    await expect(prepareNativeReview(fixtures({ eth_chainId: '0x5' }).rpc, evmIntent())).rejects.toThrow('Mainnet')
    await expect(prepareNativeReview(fixtures({ eth_getTransactionCount: '0x20000000000000' }).rpc, evmIntent())).rejects.toThrow('out of range')
  })

  it('refuses an EVM RPC that reports the wrong selected chain', async () => {
    const { rpc } = fixtures({ eth_chainId: '0x1' }, 'base')
    const intent = nativeIntent('base', 'evm', evmSender, evmRecipient, '0.1', 'base')
    await expect(prepareNativeReview(rpc, intent)).rejects.toThrow('Base Mainnet')
  })

  it('detects injected Ethereum account and chain changes even when the connected record is stale', async () => {
    let chainId = '0x1'
    let accounts = [evmSender]
    const wallet: ConnectedExternalWallet = {
      id: 'injected', chain: 'evm', name: 'Fixture', icon: '', address: evmSender, chainId: '0x1',
      provider: { request: async ({ method }) => method === 'eth_chainId' ? chainId : accounts },
    }
    await expect(checkNativeWallet(wallet, evmSender)).resolves.toBeUndefined()
    accounts = [evmRecipient, evmSender]
    await expect(checkNativeWallet(wallet, evmSender)).rejects.toThrow('account changed')
    chainId = '0x5'
    await expect(checkNativeWallet(wallet, evmSender)).rejects.toThrow('Mainnet')
  })

  it('requires the current Solana wallet account to authorize mainnet', async () => {
    const account = { address: solSender, publicKey: bs58.decode(solSender), chains: ['solana:mainnet'] as const, features: [] }
    let accounts = [account]
    const wallet: ConnectedExternalWallet = {
      id: 'standard', chain: 'solana', name: 'Fixture', icon: '', address: solSender, account,
      wallet: {
        name: 'Fixture', icon: 'data:image/svg+xml;base64,', version: '1.0.0',
        chains: ['solana:mainnet'], features: {}, get accounts() { return accounts },
      },
    }
    await expect(checkNativeWallet(wallet, solSender)).resolves.toBeUndefined()
    expect(supportsNativeSend(wallet)).toBe(false)
    await expect(checkNativeWallet({ ...wallet, solanaChain: 'solana:devnet' }, solSender)).rejects.toThrow('Mainnet')
    accounts = []
    await expect(checkNativeWallet(wallet, solSender)).rejects.toThrow('no longer authorizes')
  })
})

describe('native send submission and recovery', () => {
  it('stops invalid blockhashes, stale sender/chain/intent and changed nonces before signing', async () => {
    const sol = fixtures()
    const solOptions = submission(sol.rpc, await prepareNativeReview(sol.rpc, solIntent()), signature)
    sol.entries.isBlockhashValid = context(false)
    await expect(submitNativeTransfer(solOptions)).rejects.toThrow('no longer valid')
    sol.entries.isBlockhashValid = context(true)
    solOptions.assertCurrent.mockRejectedValueOnce(new Error('sender changed'))
    await expect(submitNativeTransfer(solOptions)).rejects.toThrow('sender changed')
    expect(solOptions.sign).not.toHaveBeenCalled()
    expect(sol.calls('sendTransaction')).toHaveLength(0)

    const eth = fixtures()
    const evmOptions = submission(eth.rpc, await prepareNativeReview(eth.rpc, evmIntent()))
    eth.entries.eth_getTransactionCount = '0x8'
    await expect(submitNativeTransfer(evmOptions)).rejects.toThrow('nonce changed')
    expect(evmOptions.sign).not.toHaveBeenCalled()
    expect(eth.calls('eth_sendRawTransaction')).toHaveLength(0)
  })

  it('re-simulates EVM transactions against current state before signing and refuses a failed or over-limit result', async () => {
    const overLimit = fixtures()
    let estimateCount = 0
    overLimit.entries.eth_estimateGas = () => ++estimateCount === 1 ? '0x5209' : '0x7000'
    const overLimitOptions = submission(overLimit.rpc, await prepareNativeReview(overLimit.rpc, evmIntent('0.1', '0x12345678')))
    await expect(submitNativeTransfer(overLimitOptions)).rejects.toThrow('no longer fits the reviewed gas limit')
    expect(overLimitOptions.sign).not.toHaveBeenCalled()
    expect(overLimit.calls('eth_sendRawTransaction')).toHaveLength(0)

    const reverted = fixtures()
    let revertEstimateCount = 0
    reverted.entries.eth_estimateGas = () => {
      if (++revertEstimateCount === 1) return '0x5209'
      throw new Error('execution reverted')
    }
    const revertedOptions = submission(reverted.rpc, await prepareNativeReview(reverted.rpc, evmIntent('0.1', '0x12345678')))
    await expect(submitNativeTransfer(revertedOptions)).rejects.toThrow('could not be simulated successfully')
    expect(revertedOptions.sign).not.toHaveBeenCalled()
    expect(reverted.calls('eth_sendRawTransaction')).toHaveLength(0)
  })

  it('re-simulates once more after signing and never broadcasts if execution changes', async () => {
    const f = fixtures()
    let estimateCount = 0
    f.entries.eth_estimateGas = () => {
      if (++estimateCount <= 2) return '0x5209'
      throw new Error('execution reverted after signing')
    }
    const options = submission(f.rpc, await prepareNativeReview(f.rpc, evmIntent('0.1', '0x12345678')))
    await expect(submitNativeTransfer(options)).rejects.toThrow('could not be simulated successfully')
    expect(options.sign).toHaveBeenCalledTimes(1)
    expect(f.calls('eth_sendRawTransaction')).toHaveLength(0)
    expect(readNativePending(options.storage)).toBeNull()
  })

  it('checks again after a signature-only prompt before committing or submitting', async () => {
    const { rpc, calls } = fixtures()
    const options = submission(rpc, await prepareNativeReview(rpc, solIntent()), signature)
    options.assertCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error('network changed during signing'))
    await expect(submitNativeTransfer(options)).rejects.toThrow('network changed during signing')
    expect(options.sign).toHaveBeenCalledTimes(1)
    expect(calls('sendTransaction')).toHaveLength(0)
    expect(readNativePending(options.storage)).toBeNull()
  })

  it('retains a Solana signature across submission timeout, polling outage and reload', async () => {
    const { rpc, entries, calls } = fixtures()
    const options = submission(rpc, await prepareNativeReview(rpc, solIntent()), signature)
    entries.sendTransaction = () => {
      expect(readNativePending(options.storage)).toMatchObject({ reference: signature, acknowledged: false })
      throw new Error('connection closed after broadcast')
    }
    const pending = await submitNativeTransfer(options)
    expect(pending.acknowledged).toBe(false)
    expect(calls('sendTransaction')).toHaveLength(1)
    await expect(submitNativeTransfer(options)).rejects.toThrow('outstanding transfer')
    expect(options.sign).toHaveBeenCalledTimes(1)
    const reloaded = readNativePending(options.storage)!
    expect(reloaded.blockhash).toBe(blockhash)
    entries.getSignatureStatuses = () => { throw new Error('RPC unavailable') }
    await expect(observeNativeTransfer(rpc, reloaded)).rejects.toThrow('RPC unavailable')
    entries.getSignatureStatuses = context([null])
    expect((await observeNativeTransfer(rpc, reloaded)).status).toBe('pending')
    entries.getBlockHeight = 151
    expect((await observeNativeTransfer(rpc, reloaded)).status).toBe('expired-unverified')
    entries.getSignatureStatuses = context([{ confirmationStatus: 'processed', err: null }])
    expect((await observeNativeTransfer(rpc, reloaded)).status).toBe('pending')
    entries.getSignatureStatuses = context([{ confirmationStatus: 'finalized', slot: 50, err: null }])
    expect((await observeNativeTransfer(rpc, reloaded)).status).toBe('pending')
    entries.getTransaction = archived
    expect(await observeNativeTransfer(rpc, reloaded)).toMatchObject({ status: 'confirmed', inclusionHeight: '50', actualFeeUnits: 5100n })
    expect(calls('getSignatureStatuses')[0].params).toEqual([[signature], { searchTransactionHistory: true }])
  })

  it('treats a Solana on-chain error as failure only after confirmation', async () => {
    const { rpc, entries } = fixtures()
    const options = submission(rpc, await prepareNativeReview(rpc, solIntent()), signature)
    const pending = await submitNativeTransfer(options)
    expect(pending.acknowledged).toBe(true)
    entries.getSignatureStatuses = context([{ confirmationStatus: 'processed', err: { InstructionError: [0, 'InsufficientFunds'] } }])
    expect((await observeNativeTransfer(rpc, pending)).status).toBe('pending')
    entries.getSignatureStatuses = context([{ confirmationStatus: 'confirmed', slot: 50, err: { InstructionError: [0, 'InsufficientFunds'] } }])
    entries.getTransaction = { ...archived, meta: { ...archived.meta, err: { InstructionError: [0, 'InsufficientFunds'] },
      postBalances: [payerBefore - 5100n, 21, 1] } }
    expect(await observeNativeTransfer(rpc, pending)).toMatchObject({ status: 'failed', actualFeeUnits: 5100n })
  })

  it('finds confirmation on a secondary Solana RPC when the first RPC lacks history', async () => {
    const { rpc, entries } = fixtures()
    const options = submission(rpc, await prepareNativeReview(rpc, solIntent()), signature)
    const pending = await submitNativeTransfer(options)
    entries.getSignatureStatuses = (_params: unknown[], endpoint: string) =>
      context([endpoint.includes('backup') ? { confirmationStatus: 'finalized', slot: 50, err: null } : null])
    entries.getTransaction = archived
    expect((await observeNativeTransfer(rpc, pending)).status).toBe('confirmed')
  })

  it('recovers the original finalized transfer and its charged fee from a secondary archive after expiry, including an older stored record', async () => {
    const f = fixtures({ getBlockHeight: 151 })
    const options = submission(f.rpc, await prepareNativeReview(f.rpc, solIntent()), signature)
    await submitNativeTransfer(options)
    const saved = readNativePending(options.storage)!
    const { blockhash: originalHash, ...legacy } = saved
    expect(originalHash).toBe(blockhash)
    options.storage.setItem('pdao-native-send-pending-v1', JSON.stringify(legacy))
    const reloadedLegacy = readNativePending(options.storage)!
    f.entries.getTransaction = (params: unknown[], endpoint: string) => {
      expect(params).toEqual([signature, { encoding: 'base64', commitment: 'finalized', maxSupportedTransactionVersion: 0 }])
      return endpoint.includes('backup') ? archived : null
    }
    for (const record of [saved, reloadedLegacy]) {
      expect(await observeNativeTransfer(f.rpc, record)).toMatchObject({ status: 'confirmed', actualFeeUnits: 5100n, inclusionHeight: '50',
        pending: { reference: signature, feeUnits: '5000', acknowledged: true } })
    }
    expect(f.calls('getTransaction')).toHaveLength(4)
    expect(options.sign).toHaveBeenCalledTimes(1)
    expect(f.calls('sendTransaction')).toHaveLength(1)
  })

  it('keeps the original pending on unavailable, inconsistent or substituted archival evidence', async () => {
    const f = fixtures({ getBlockHeight: 151, getTransaction: archived })
    const options = submission(f.rpc, await prepareNativeReview(f.rpc, solIntent()), signature)
    const pending = await submitNativeTransfer(options)
    for (const change of [{ from: solRecipient }, { to: solSender }, { units: '9007199254740992' },
      { reference: bs58.encode(new Uint8Array(64).fill(9)) }, { blockhash: solRecipient }]) {
      await expect(observeNativeTransfer(f.rpc, { ...pending, ...change })).rejects.toThrow()
    }
    const invalidSignature = new Uint8Array(64).fill(9)
    const receiptWithWire = (bytes: Uint8Array | number[]) => ({ ...archived, transaction: [Buffer.from(bytes).toString('base64'), 'base64'] })
    f.entries.getTransaction = receiptWithWire([1, ...invalidSignature, ...message])
    await expect(observeNativeTransfer(f.rpc, { ...pending, reference: bs58.encode(invalidSignature) })).rejects.toThrow('signed Solana receipt')
    for (const receipt of [receiptWithWire([1, ...originalSignature, ...message, 0]), { ...archived, version: 0 },
      { ...archived, meta: null }, { ...archived, meta: { err: null } }, { ...archived, meta: { err: null, fee: -1 } },
      { ...archived, meta: { fee: 0 } }, { ...archived, meta: { err: false, fee: 1 } },
      { ...archived, meta: { ...archived.meta, fee: 5099 } }, { ...archived, meta: { ...archived.meta, preBalances: [] } },
      { ...archived, meta: { ...archived.meta, postBalances: [5000, 9007199254741013n, 1] } }, () => { throw new Error('Archive unavailable') }]) {
      f.entries.getTransaction = receipt
      await expect(observeNativeTransfer(f.rpc, pending)).rejects.toThrow()
    }
    f.entries.getTransaction = null
    expect(await observeNativeTransfer(f.rpc, pending)).toEqual({ pending, status: 'expired-unverified' })
    f.entries.getTransaction = archived
    for (const status of [{ slot: 51, err: null }, { slot: 50, err: 'AccountNotFound' }]) {
      f.entries.getSignatureStatuses = context([{ confirmationStatus: 'confirmed', ...status }])
      await expect(observeNativeTransfer(f.rpc, pending)).rejects.toThrow('conflicts')
    }
    expect(readNativePending(options.storage)).toEqual(pending)
    expect(options.sign).toHaveBeenCalledTimes(1)
    expect(f.calls('sendTransaction')).toHaveLength(1)
  })

  it('does not query a non-mainnet archive and verifies the fee-only delta on a failed archived transfer', async () => {
    const f = fixtures({ getBlockHeight: 151 })
    const options = submission(f.rpc, await prepareNativeReview(f.rpc, solIntent()), signature)
    const pending = await submitNativeTransfer(options)
    const archiveHosts: string[] = []
    f.entries.getTransaction = (_params: unknown[], endpoint: string) => {
      archiveHosts.push(endpoint)
      return endpoint.includes('backup') ? { ...archived, meta: { ...archived.meta, err: 'AccountNotFound',
        postBalances: [payerBefore - 5100n, 21, 1] } } : null
    }
    f.entries.getGenesisHash = (_params: unknown[], host: string) => host.includes('backup') ? blockhash : '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
    expect(await observeNativeTransfer(f.rpc, pending)).toEqual({ pending, status: 'expired-unverified' })
    expect(archiveHosts).toEqual(['https://sol.invalid'])
    f.entries.getGenesisHash = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
    expect(await observeNativeTransfer(f.rpc, pending)).toMatchObject({ status: 'failed', inclusionHeight: '50', actualFeeUnits: 5100n })
  })

  it('requires matching Solana mainnet evidence when selecting a broadcast or receipt endpoint', async () => {
    const f = fixtures()
    const review = await prepareNativeReview(f.rpc, solIntent())
    const opt = submission(f.rpc, review, signature)
    const pending = await submitNativeTransfer(opt)
    f.entries.getGenesisHash = blockhash
    await expect(f.rpc.broadcaster(review)).rejects.toThrow('No mainnet RPC')
    await expect(observeNativeTransfer(f.rpc, pending)).rejects.toThrow('not on Mainnet')
    expect(f.calls('getSignatureStatuses')).toHaveLength(0)
  })

  it('unblocks a definitive Solana preflight rejection and retains an already-processed outcome', async () => {
    const { rpc, entries, calls } = fixtures()
    const options = submission(rpc, await prepareNativeReview(rpc, solIntent()), signature)
    const preflight = (err: unknown) => () => Response.json({
      jsonrpc: '2.0', id: 1, error: { code: -32002, message: 'Simulation failed', data: { err } },
    })
    entries.sendTransaction = preflight({ InstructionError: [0, 'InsufficientFunds'] })
    await expect(submitNativeTransfer(options)).rejects.toThrow('preflight rejected')
    expect(readNativePending(options.storage)).toBeNull()
    entries.sendTransaction = preflight('AlreadyProcessed')
    await expect(submitNativeTransfer(options)).resolves.toMatchObject({ reference: signature, acknowledged: false })
    expect(calls('sendTransaction')).toHaveLength(2)
  })

  it('recovers local ETH by its precomputed hash after an ambiguous raw send', async () => {
    const { rpc, entries, calls } = fixtures({ eth_sendRawTransaction: () => new Response('', { status: 503 }) })
    const options = submission(rpc, await prepareNativeReview(rpc, evmIntent()))
    await expect(submitNativeTransfer(options)).resolves.toMatchObject({ reference: hash, acknowledged: false })
    expect(calls('eth_sendRawTransaction')).toHaveLength(1)
    const reloaded = readNativePending(options.storage)!
    entries.eth_getTransactionByHash = evmTransaction()
    expect(await observeNativeTransfer(rpc, reloaded)).toMatchObject({ status: 'pending', pending: { acknowledged: true } })
    entries.eth_getTransactionReceipt = receipt(replacementHash)
    await expect(observeNativeTransfer(rpc, reloaded)).rejects.toThrow('Invalid Ethereum transaction receipt')
    entries.eth_getTransactionReceipt = receipt(hash, '0x0')
    expect((await observeNativeTransfer(rpc, reloaded)).status).toBe('failed')
    entries.eth_getTransactionReceipt = receipt()
    expect(await observeNativeTransfer(rpc, reloaded)).toMatchObject({ status: 'confirmed', actualFeeUnits: 21000n, inclusionHeight: '52' })
    entries.eth_getBlockByNumber = { number: '0x34', hash: blockHash, transactions: [replacementHash] }
    expect((await observeNativeTransfer(rpc, reloaded)).status).toBe('pending')
    entries.eth_getBlockByNumber = { number: '0x34', hash: replacementHash }
    expect((await observeNativeTransfer(rpc, reloaded)).status).toBe('pending')
  })

  it('persists and verifies contract calldata in a reviewed EVM payment recovery record', async () => {
    const data = '0x12345678deadbeef'
    const { rpc, entries } = fixtures({ eth_getBlockByNumber: { number: '0x34', hash: blockHash, baseFeePerGas: '0x3b9aca00', transactions: [hash] } })
    const review = await prepareNativeReview(rpc, evmIntent('0.1', data))
    const options = submission(rpc, review)
    const pending = await submitNativeTransfer(options)
    expect(readNativePending(options.storage)).toMatchObject({ data, to: evmRecipient, units: '100000000000000000', reference: hash })
    entries.eth_getTransactionByHash = { ...evmTransaction(), input: data }
    entries.eth_getTransactionReceipt = receipt()
    await expect(observeNativeTransfer(rpc, readNativePending(options.storage)!)).resolves.toMatchObject({ status: 'confirmed' })
    entries.eth_getTransactionByHash = evmTransaction()
    await expect(observeNativeTransfer(rpc, pending)).rejects.toThrow('does not match')
  })

  it('recovers a zero-value EVM contract call without weakening Arc transfer validation', async () => {
    const data = '0x095ea7b30000000000000000000000003333333333333333333333333333333333333333'
    const { rpc, entries } = fixtures({ eth_getBlockByNumber: { number: '0x34', hash: blockHash, baseFeePerGas: '0x3b9aca00', transactions: [hash] } })
    const intent = nativeIntent('dapp:approval', 'evm', evmSender, evmRecipient, '0', 'ethereum', data)
    const review = await prepareNativeReview(rpc, intent)
    expect(review).toMatchObject({ chain: 'evm', intent: { units: 0n, data } })
    const options = submission(rpc, review)
    const pending = await submitNativeTransfer(options)
    expect(readNativePending(options.storage)).toMatchObject({ data, to: evmRecipient, units: '0', reference: hash })
    entries.eth_getTransactionByHash = { ...evmTransaction(), value: '0x0', input: data }
    entries.eth_getTransactionReceipt = receipt()
    await expect(observeNativeTransfer(rpc, readNativePending(options.storage)!)).resolves.toMatchObject({ status: 'confirmed' })
    entries.eth_getTransactionByHash = { ...evmTransaction(), value: '0x0', input: '0x095ea7b3' }
    await expect(observeNativeTransfer(rpc, pending)).rejects.toThrow('does not match')
    expect(() => nativeIntent('arc-dapp', 'evm', evmSender, evmRecipient, '0', 'arc', data)).toThrow('positive USDC amount')
  })

  it('recovers Arc USDC only when the wallet transaction and finalized receipt prove the reviewed token transfer', async () => {
    const { rpc, entries } = fixtures({
      eth_chainId: '0x13b2',
      eth_getBlockByNumber: { number: '0x34', hash: blockHash, baseFeePerGas: '0x3b9aca00', transactions: [hash] },
    }, 'arc')
    const intent = nativeIntent('arc-wallet', 'evm', evmSender, evmRecipient, '0.1', 'arc')
    const options = submission(rpc, await prepareNativeReview(rpc, intent))
    const transferData = `0xa9059cbb${evmRecipient.slice(2).toLowerCase().padStart(64, '0')}${intent.units.toString(16).padStart(64, '0')}`
    const externalEvm = vi.fn(async (method: string, params: unknown[]) => {
      if (method === 'eth_getTransactionCount') return '0x7'
      expect(method).toBe('eth_sendTransaction')
      expect(params[0]).toMatchObject({
        from: evmSender, to: ARC_USDC_ADDRESS, value: '0x0', data: transferData, chainId: '0x13b2',
      })
      return hash
    })
    const pending = await submitNativeTransfer({ ...options, externalEvm })
    entries.eth_getTransactionByHash = {
      hash, from: evmSender, to: ARC_USDC_ADDRESS, value: '0x0', input: transferData, nonce: '0x7', chainId: '0x13b2',
    }
    const fromTopic = `0x${evmSender.slice(2).toLowerCase().padStart(64, '0')}`
    const toTopic = `0x${evmRecipient.slice(2).toLowerCase().padStart(64, '0')}`
    const transferLog = {
      address: '0xfffffffffffffffffffffffffffffffffffffffe',
      topics: [
        '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
        fromTopic, toTopic,
      ],
      data: `0x${intent.units.toString(16).padStart(64, '0')}`,
    }
    entries.eth_getTransactionReceipt = receipt(hash)
    await expect(observeNativeTransfer(rpc, pending)).rejects.toThrow('does not prove')
    entries.eth_getTransactionReceipt = { ...receipt(hash), logs: [transferLog] }
    await expect(observeNativeTransfer(rpc, pending)).resolves.toMatchObject({
      status: 'confirmed', actualFeeUnits: 21000n, inclusionHeight: '52',
    })
    entries.eth_getTransactionReceipt = { ...receipt(hash), logs: [{ ...transferLog, data: `0x${'0'.repeat(63)}1` }] }
    await expect(observeNativeTransfer(rpc, pending)).rejects.toThrow('does not prove')
  })

  it('recovers an external ETH timeout with a matching wallet hash and never resends', async () => {
    const { rpc, entries } = fixtures()
    const review = await prepareNativeReview(rpc, evmIntent())
    const options = submission(rpc, review)
    const externalEvm = vi.fn(async (method: string, params: unknown[]) => {
      if (method === 'eth_getTransactionCount') return '0x7'
      expect(params).toMatchObject([{ from: evmSender, to: evmRecipient, nonce: '0x7', chainId: '0x1', gas: '0x6278' }])
      expect(readNativePending(options.storage)).toMatchObject({ reference: null, acknowledged: false })
      throw new Error('provider response lost')
    })
    await expect(submitNativeTransfer({ ...options, externalEvm })).resolves.toMatchObject({ reference: null, acknowledged: false })
    await expect(submitNativeTransfer({ ...options, externalEvm })).rejects.toThrow('outstanding transfer')
    expect(externalEvm.mock.calls.filter(([method]) => method === 'eth_sendTransaction')).toHaveLength(1)
    expect(options.sign).not.toHaveBeenCalled()
    const reloaded = readNativePending(options.storage)!
    entries.eth_getTransactionByHash = { ...evmTransaction(), to: evmSender }
    await expect(observeNativeTransfer(rpc, reloaded, hash)).rejects.toThrow('does not match')
    entries.eth_getTransactionByHash = evmTransaction()
    let observation = await observeNativeTransfer(rpc, reloaded, hash)
    expect(persistNativeObservation(options.storage, observation)).toBe(true)
    expect(readNativePending(options.storage)).toMatchObject({ reference: hash, acknowledged: true })
    entries.eth_getTransactionByHash = evmTransaction(replacementHash)
    expect((await observeNativeTransfer(rpc, readNativePending(options.storage)!, replacementHash)).pending.reference).toBe(hash)
    entries.eth_getTransactionReceipt = receipt(replacementHash)
    const original = readNativePending(options.storage)!
    observation = await observeNativeTransfer(rpc, original, replacementHash)
    expect(observation.status).toBe('confirmed')
    expect(persistNativeObservation(options.storage, observation)).toBe(true)
    expect(readNativePending(options.storage)).toMatchObject({ originalReference: hash, reference: replacementHash })
    clearNativePending(options.storage, original.id)
    expect(readNativePending(options.storage)).toBeNull()
  })

  it('makes a pending wallet prompt recoverable and prevents late completion from overwriting a different handoff', async () => {
    const f = fixtures()
    const options = submission(f.rpc, await prepareNativeReview(f.rpc, evmIntent()))
    let finish!: (hash: string) => void
    const prompt = new Promise<string>(resolve => { finish = resolve })
    const externalEvm = vi.fn(async (method: string) => method === 'eth_getTransactionCount' ? '0x7' : prompt)
    const onWalletHandoff = vi.fn()
    const held = await submitNativeTransfer({ ...options, externalEvm, onWalletHandoff })
    expect(readNativePending(options.storage)).toMatchObject({ reference: null, id: held.id })
    await expect(submitNativeTransfer({ ...options, externalEvm })).rejects.toThrow('outstanding')
    finish(hash)
    const response = await onWalletHandoff.mock.calls[0][1]
    expect(recordWalletHandoff(options.storage, held, response)).toMatchObject({ reference: hash })
    expect(recordWalletHandoff(options.storage, held, 'declined')).toMatchObject({ reference: hash })
    clearNativePending(options.storage, held.id)
    expect(recordWalletHandoff(options.storage, held, response)).toBeNull()
    expect(externalEvm.mock.calls.filter(([method]) => method === 'eth_sendTransaction')).toHaveLength(1)
  })

  it('clears the reservation after an explicit EIP-1193 rejection', async () => {
    const { rpc } = fixtures()
    const options = submission(rpc, await prepareNativeReview(rpc, evmIntent()))
    const externalEvm = vi.fn(async (method: string) => {
      if (method === 'eth_getTransactionCount') return '0x7'
      throw Object.assign(new Error('rejected'), { code: 4001 })
    })
    await expect(submitNativeTransfer({ ...options, externalEvm })).rejects.toThrow('declined')
    expect(readNativePending(options.storage)).toBeNull()
  })

  it('fails before provider invocation if the durable reservation cannot be saved', async () => {
    const { rpc } = fixtures()
    const options = submission(rpc, await prepareNativeReview(rpc, evmIntent()))
    options.storage.setItem = () => { throw new Error('storage disabled') }
    const externalEvm = vi.fn(async () => '0x7')
    await expect(submitNativeTransfer({ ...options, externalEvm })).rejects.toThrow('storage disabled')
    expect(externalEvm).toHaveBeenCalledTimes(1)
    expect(externalEvm).toHaveBeenCalledWith('eth_getTransactionCount', [evmSender, 'pending'])
  })
})
