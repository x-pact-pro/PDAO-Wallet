import { verifyAsync } from '@noble/ed25519'
import { Connection, VersionedTransaction } from '@solana/web3.js'
import bs58 from 'bs58'
import { jupiterMessageHash, readJupiterChainStatus, readJupiterReceipt, saveJupiterReceipt, SOL_MINT, USDC_MINT, type JupiterReceipt } from './jupiterOrder'
import { parseTradePriceReview, type TradePriceReview } from './executionPrice'
import { bytesToNativeBase64 } from './nativeSend'
import { preparePumpCurve, simulatePump, type PumpQuote, type PumpQuoteRpc, type PumpSelection } from './pumpCurve'
import { solanaMainnetRpcUrl } from './solanaMainnet'
import type { PreparedSolanaTransaction } from './walletVault'
import { assertNewSwapSignature, checkPriorSwap, pumpReceiptKey as receiptKey } from './swapReceiptHistory'

type PumpRpc = PumpQuoteRpc & Pick<Connection, 'sendRawTransaction' | 'getSignatureStatuses' | 'getBlockHeight' | 'isBlockhashValid' | 'getTransaction' | 'getGenesisHash'>
type PumpExecution = {
  signal: AbortSignal
  assertCurrent(): void
  sign(transaction: PreparedSolanaTransaction): Promise<string>
  onReceipt(receipt: JupiterReceipt): void
  acknowledgedSignature?: string
}
type PumpLock = (action: () => Promise<void>) => Promise<void>

export function describePumpPriceReview(quote: PumpQuote): TradePriceReview {
  const buy = quote.selection.side === 'buy'
  const tokenLabel = quote.selection.mint === USDC_MINT ? 'USDC' : 'Selected token'
  const review = parseTradePriceReview({
    inputMint: buy ? SOL_MINT : quote.selection.mint,
    outputMint: buy ? quote.selection.mint : SOL_MINT,
    inputLabel: buy ? 'SOL' : tokenLabel,
    outputLabel: buy ? tokenLabel : 'SOL',
    inputDecimals: quote.input.decimals,
    outputDecimals: quote.output.decimals,
    inputUnits: quote.input.units.toString(),
    expectedOutputUnits: quote.output.units.toString(),
    minimumOutputUnits: quote.minimum.units.toString(),
  })
  if (!review) throw new Error('The execution price could not be reviewed for this Pump trade.')
  return review
}

export function createPumpTradeAdapter(rpc: PumpRpc, storage: () => Pick<Storage, 'getItem' | 'setItem'>,
  withLock: PumpLock, now = Date.now) {
  const quotes = new WeakMap<PumpQuote, Awaited<ReturnType<typeof preparePumpCurve>>>()
  const readReceipt = () => {
    const raw = storage().getItem(receiptKey)
    const current = readJupiterReceipt({ getItem: () => raw })
    if (raw !== null && !current) throw new Error('The saved Pump receipt is invalid. Verify the previous trade before continuing.')
    return current
  }
  const readStatus = (receipt: JupiterReceipt) => readJupiterChainStatus(rpc, receipt)
  return {
    async quote(selection: PumpSelection, signal: AbortSignal) {
      const prepared = await preparePumpCurve(rpc, Object.freeze({ ...selection }), signal, now)
      quotes.set(prepared.quote, prepared)
      return prepared.quote
    },
    execute(quote: PumpQuote, options: PumpExecution) {
      return withLock(async () => {
        const prepared = quotes.get(quote)
        if (!prepared) throw new Error('Request a fresh Pump quote before signing.')
        const current = () => {
          options.signal.throwIfAborted()
          options.assertCurrent()
          if (now() >= quote.expiresAt) throw new Error('This Pump quote expired. Request a fresh quote.')
        }
        current()
        const previous = readReceipt()
        const unsigned = prepared.transaction
        const messageHash = await jupiterMessageHash(unsigned)
        await checkPriorSwap(storage(), receiptKey, previous, messageHash, prepared.blockhash, options.acknowledgedSignature, readStatus, options.onReceipt)
        current()
        await simulatePump(rpc, prepared, options.signal)
        current()
        quotes.delete(quote)
        const priceReview = describePumpPriceReview(prepared.quote)
        current()
        const signedBase64 = await options.sign({ version: 'v0', requiredSigners: [quote.selection.payer],
          transactionBase64: bytesToNativeBase64(unsigned.serialize()) })
        current()
        if (typeof signedBase64 !== 'string' || signedBase64.length > 1644) throw new Error('Invalid signed Pump transaction.')
        const signedWire = Uint8Array.from(atob(signedBase64), value => value.charCodeAt(0))
        const signed = VersionedTransaction.deserialize(signedWire)
        const [signature] = signed.signatures
        if (bytesToNativeBase64(signed.serialize()) !== signedBase64 ||
          bytesToNativeBase64(signed.message.serialize()) !== bytesToNativeBase64(unsigned.message.serialize()) ||
          signed.signatures.length !== 1 || signature?.length !== 64 ||
          !await verifyAsync(signature, signed.message.serialize(), unsigned.message.staticAccountKeys[0].toBytes(), { zip215: false })) {
          throw new Error('The wallet changed the reviewed Pump transaction or returned an invalid signature.')
        }
        const validity = await rpc.isBlockhashValid(prepared.blockhash, { commitment: 'confirmed', minContextSlot: prepared.slot })
        if (validity.value !== true) throw new Error('The Solana blockhash expired while waiting for approval. Request a fresh quote.')
        current()
        const receipt = Object.freeze({ signature: bs58.encode(signature), blockhash: prepared.blockhash,
          lastValidBlockHeight: prepared.lastValidBlockHeight.toString(), messageHash, priceReview })
        const store = storage()
        if (readReceipt()?.signature !== previous?.signature) throw new Error('The saved Pump receipt changed. Check the original transaction.')
        assertNewSwapSignature(store, receiptKey, receipt.signature, previous)
        saveJupiterReceipt({ setItem: (_, value) => store.setItem(receiptKey, value) }, receipt)
        const saved = readReceipt()
        if (saved?.signature !== receipt.signature || saved.messageHash !== receipt.messageHash ||
          JSON.stringify(saved.priceReview) !== JSON.stringify(priceReview)) {
          throw new Error('Could not persist the Pump receipt. Transaction was not submitted.')
        }
        options.onReceipt(receipt)
        try {
          const accepted = await rpc.sendRawTransaction(signedWire, { skipPreflight: false, preflightCommitment: 'confirmed',
            minContextSlot: BigInt(prepared.slot), maxRetries: 0n })
          if (accepted === receipt.signature) return
        } catch { /* Recover exclusively by the original signed transaction ID. */ }
        throw new Error('Pump submission outcome is unknown. Check the saved Solana transaction before trading again.')
      })
    },
    readReceipt,
    readStatus,
  }
}

const connection = new Connection(solanaMainnetRpcUrl, { commitment: 'confirmed', disableRetryOnRateLimit: true })
export const pumpTradeAdapter = createPumpTradeAdapter(connection, () => globalThis.localStorage, async action => {
  const locks = globalThis.navigator?.locks
  if (!locks) throw new Error('This browser cannot safely coordinate Pump trades across tabs.')
  await locks.request('pdao-pump-curve-execution', { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('Another Pump transaction approval is already pending.')
    await action()
  })
})
