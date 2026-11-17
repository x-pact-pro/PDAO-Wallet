import { useState } from 'react'
import { Connection, VersionedTransaction } from '@solana/web3.js'
import { ArrowDownUp, ShieldCheck, X } from 'lucide-react'
import type { WalletRecord } from './types'
import { getSigningKeys, unlockWallet } from './crypto'

const SOL = 'So11111111111111111111111111111111111111112'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
type Direction = 'SOL_USDC' | 'USDC_SOL'
type Quote = { inputMint: string; outputMint: string; inAmount: string; outAmount: string; priceImpactPct: string; routePlan: unknown[]; [key: string]: unknown }

export default function SolanaSwap({ wallet, close, done }: { wallet: WalletRecord; close: () => void; done: (message: string) => void }) {
  const [direction, setDirection] = useState<Direction>('SOL_USDC')
  const [amount, setAmount] = useState('0.01')
  const [slippage, setSlippage] = useState('50')
  const [quote, setQuote] = useState<Quote>()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const inputDecimals = direction === 'SOL_USDC' ? 9 : 6
  const outputDecimals = direction === 'SOL_USDC' ? 6 : 9
  const inputSymbol = direction === 'SOL_USDC' ? 'SOL' : 'USDC'
  const outputSymbol = direction === 'SOL_USDC' ? 'USDC' : 'SOL'

  async function getQuote() {
    setWorking(true); setError(''); setQuote(undefined)
    try {
      const units = Math.round(Number(amount) * 10 ** inputDecimals)
      if (!Number.isSafeInteger(units) || units <= 0) throw new Error('Enter a valid amount')
      const inputMint = direction === 'SOL_USDC' ? SOL : USDC; const outputMint = direction === 'SOL_USDC' ? USDC : SOL
      const response = await fetch(`https://lite-api.jup.ag/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${units}&slippageBps=${Number(slippage)}&restrictIntermediateTokens=true`)
      const value = await response.json()
      if (!response.ok || value.error) throw new Error(value.error || 'Jupiter quote failed')
      setQuote(value as Quote)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Quote failed') } finally { setWorking(false) }
  }

  async function execute() {
    setWorking(true); setError('')
    try {
      if (!quote) throw new Error('Refresh the quote first')
      const payload = await unlockWallet(wallet); const keys = getSigningKeys(payload.mnemonic)
      const response = await fetch('https://lite-api.jup.ag/swap/v1/swap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ quoteResponse: quote, userPublicKey: keys.solana.publicKey.toBase58(), dynamicComputeUnitLimit: true, dynamicSlippage: true, prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 1_000_000, priorityLevel: 'high' } } }) })
      const value = await response.json() as { swapTransaction?: string; lastValidBlockHeight?: number; error?: string }
      if (!response.ok || !value.swapTransaction) throw new Error(value.error || 'Jupiter did not return a swap transaction')
      const transaction = VersionedTransaction.deserialize(Uint8Array.from(atob(value.swapTransaction), (char) => char.charCodeAt(0)))
      transaction.sign([keys.solana])
      const connection = new Connection(window.PDAO_CONFIG.solanaRpc, 'confirmed')
      const signature = await connection.sendRawTransaction(transaction.serialize(), { maxRetries: 3, skipPreflight: false })
      const latest = await connection.getLatestBlockhash('confirmed')
      await connection.confirmTransaction({ signature, blockhash: latest.blockhash, lastValidBlockHeight: value.lastValidBlockHeight || latest.lastValidBlockHeight }, 'confirmed')
      done(`Solana Mainnet swap confirmed: ${signature}`)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Swap failed') } finally { setWorking(false) }
  }

  return <div className="modal-backdrop"><div className="modal"><button className="modal-x" onClick={close}><X/></button><h2>Swap on Solana Mainnet</h2><p>Jupiter supplies the executable route. PDAO Wallet signs locally and broadcasts only after your confirmation.</p><div className="swap-direction"><button className={direction === 'SOL_USDC' ? 'active' : ''} onClick={() => { setDirection('SOL_USDC'); setQuote(undefined) }}>SOL → USDC</button><button onClick={() => { setDirection(direction === 'SOL_USDC' ? 'USDC_SOL' : 'SOL_USDC'); setQuote(undefined) }}><ArrowDownUp/></button><button className={direction === 'USDC_SOL' ? 'active' : ''} onClick={() => { setDirection('USDC_SOL'); setQuote(undefined) }}>USDC → SOL</button></div><label>Amount ({inputSymbol})<input inputMode="decimal" value={amount} onChange={(event) => { setAmount(event.target.value); setQuote(undefined) }}/></label><label>Maximum slippage (basis points)<input inputMode="numeric" value={slippage} onChange={(event) => { setSlippage(event.target.value); setQuote(undefined) }}/></label><button className="secondary full" onClick={getQuote} disabled={working}>Get live Mainnet quote</button>{quote && <div className="swap-quote"><small>YOU RECEIVE (ESTIMATED)</small><strong>{(Number(quote.outAmount) / 10 ** outputDecimals).toLocaleString(undefined, { maximumFractionDigits: 8 })} {outputSymbol}</strong><span>Price impact {quote.priceImpactPct || '0'}% · {quote.routePlan.length} route step(s)</span></div>}{error && <div className="form-error">{error}</div>}{quote && <button className="primary full" onClick={execute} disabled={working}><ShieldCheck/> {working ? 'Signing and confirming…' : 'Confirm and execute swap'}</button>}</div></div>
}
