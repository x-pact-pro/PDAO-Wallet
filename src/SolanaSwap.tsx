import { useState } from 'react'
import { Connection, PublicKey, VersionedTransaction } from '@solana/web3.js'
import { ArrowDownUp, ShieldCheck, X } from 'lucide-react'
import type { WalletRecord } from './types'
import { getSigningKeys, unlockWallet } from './crypto'
import { inspectJupiterSwap } from './solanaTransactionSecurity'
import { pinnedSolanaRpc } from './trustedEndpoints'

// Jupiter Swap V2 /order + /execute; no signing keys ever leave this browser.
// Requests use public, rate-limited Jupiter access. Do not put server API keys here.
const API = 'https://api.jup.ag/swap/v2'
const SOL = 'So11111111111111111111111111111111111111112'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
type Direction = 'SOL_USDC' | 'USDC_SOL'
type Order = {
  transaction?: string | null
  requestId?: string
  outAmount?: string
  router?: string
  errorCode?: number
  errorMessage?: string
}

function toUnits(value: string, decimals: number): string {
  if (!/^\d+(?:\.\d+)?$/.test(value.trim())) throw new Error('Enter a valid positive amount')
  const [whole, fraction = ''] = value.trim().split('.')
  if (fraction.length > decimals) throw new Error(`Maximum ${decimals} decimal places`)
  const raw = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((fraction.padEnd(decimals, '0') || '0'))
  if (raw <= 0n) throw new Error('Amount must be greater than zero')
  return raw.toString()
}

function fromUnits(value: string, decimals: number): string {
  const n = BigInt(value)
  const whole = n / 10n ** BigInt(decimals)
  const fraction = (n % 10n ** BigInt(decimals)).toString().padStart(decimals, '0').replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole.toString()
}

async function requestOrder(params: URLSearchParams): Promise<Order> {
  const response = await fetch(`${API}/order?${params}`)
  const payload = await response.json().catch(() => ({})) as Order
  if (!response.ok) throw new Error(payload.errorMessage || `Jupiter returned HTTP ${response.status}`)
  if (!payload.outAmount) throw new Error(payload.errorMessage || 'Jupiter returned no executable quote')
  return payload
}

export default function SolanaSwap({ wallet, externalAddress, close, done }: {
  wallet?: WalletRecord; externalAddress?: string; close: () => void; done: (message: string) => void
}) {
  const walletAddress = externalAddress || wallet?.solanaAddress || ''
  const [direction, setDirection] = useState<Direction>('SOL_USDC')
  const [amount, setAmount] = useState('0.01')
  const [slippage, setSlippage] = useState('50')
  const [quote, setQuote] = useState<Order>()
  const [quotedAmount, setQuotedAmount] = useState('')
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const inputDecimals = direction === 'SOL_USDC' ? 9 : 6
  const outputDecimals = direction === 'SOL_USDC' ? 6 : 9
  const inputSymbol = direction === 'SOL_USDC' ? 'SOL' : 'USDC'
  const outputSymbol = direction === 'SOL_USDC' ? 'USDC' : 'SOL'
  const inputMint = direction === 'SOL_USDC' ? SOL : USDC
  const outputMint = direction === 'SOL_USDC' ? USDC : SOL

  function parameters(taker?: string) {
    const bps = Number(slippage)
    if (!Number.isInteger(bps) || bps < 1 || bps > 500) throw new Error('Slippage must be between 1 and 500 basis points')
    const query = new URLSearchParams({
      inputMint, outputMint, amount: toUnits(amount, inputDecimals),
      slippageBps: String(bps),
    })
    if (taker) query.set('taker', taker)
    return query
  }

  async function getQuote() {
    setWorking(true); setError(''); setQuote(undefined)
    try {
      const next = await requestOrder(parameters())
      setQuote(next)
      setQuotedAmount(amount)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Quote failed') }
    finally { setWorking(false) }
  }

  async function execute() {
    setWorking(true); setError('')
    try {
      if (!quote?.outAmount || amount !== quotedAmount) throw new Error('Get a fresh quote before confirming')
      // Fetch a fresh executable transaction after the user approves the displayed direction and amount.
      const executable = await requestOrder(parameters(walletAddress))
      if (!executable.transaction || !executable.requestId) {
        throw new Error(executable.errorMessage || 'Jupiter could not build an executable transaction')
      }
      const bps = BigInt(slippage)
      const minimum = BigInt(quote.outAmount) * (10_000n - bps) / 10_000n
      if (BigInt(executable.outAmount || '0') < minimum) {
        throw new Error('Price moved beyond the selected slippage; refresh the quote')
      }
      const transaction = VersionedTransaction.deserialize(
        Uint8Array.from(atob(executable.transaction), (char) => char.charCodeAt(0)),
      )
      const connection = new Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed')
      const payer = new PublicKey(walletAddress)
      const inspected = await inspectJupiterSwap({
        connection,
        transaction,
        payer,
        inputMint,
        inputAmount: BigInt(toUnits(amount, inputDecimals)),
      })
      const approved = window.confirm([
        'PDAO Wallet · inspected Solana Mainnet swap',
        `Spend exactly: ${amount} ${inputSymbol}`,
        `Receive at least: ${fromUnits(minimum.toString(), outputDecimals)} ${outputSymbol}`,
        `Maximum slippage: ${slippage} bps`,
        `Wallet: ${walletAddress}`,
        `Transaction fingerprint: ${inspected.messageHash}`,
        `Approved programs: ${inspected.programs.join(', ')}`,
        '',
        'Sign and broadcast this exact inspected transaction?',
      ].join('\n'))
      if (!approved) throw new Error('Swap cancelled before signing')
      let signed = transaction
      if (externalAddress) {
        // The injected provider is not a source of transaction instructions: it can only
        // sign the exact inspected transaction. Any mutation is rejected before broadcast.
        type SolanaProvider = {
          publicKey?: { toString(): string }
          connect?: () => Promise<{ publicKey: { toString(): string } }>
          signTransaction?: (tx: VersionedTransaction) => Promise<VersionedTransaction>
        }
        // Multiple extensions may coexist. Never assume the first injected wallet
        // controls the selected account; resolve the exact public key first.
        const candidates = [window.phantom?.solana, window.solflare, window.solana]
          .filter((candidate, index, all) => !!candidate && all.indexOf(candidate) === index) as SolanaProvider[]
        let provider = candidates.find(candidate => candidate.publicKey?.toString() === externalAddress)
        if (!provider) {
          for (const candidate of candidates) {
            if (!candidate.connect) continue
            try {
              const connected = await candidate.connect()
              if (connected.publicKey.toString() === externalAddress) {
                provider = candidate
                break
              }
            } catch { /* User can decline a different provider; no signing occurs. */ }
          }
        }
        if (!provider?.signTransaction || provider.publicKey?.toString() !== externalAddress)
          throw new Error('Connect the exact Phantom/Solflare account selected for this trade')
        const messageBytes = transaction.message.serialize()
        const returned = await provider.signTransaction(transaction)
        if (!(returned instanceof VersionedTransaction)) throw new Error('The connected wallet did not return a signed v0 transaction')
        const signedMessage = returned.message.serialize()
        if (messageBytes.length !== signedMessage.length ||
          !messageBytes.every((value, i) => value === signedMessage[i]))
          throw new Error('External wallet changed the inspected transaction; nothing was broadcast')
        signed = returned
      } else {
        if (!wallet) throw new Error('Select a wallet to sign this transaction')
        // Materialize the mnemonic only after simulation and exact approval.
        const payload = await unlockWallet(wallet)
        const keys = getSigningKeys(payload.mnemonic)
        if (keys.solana.publicKey.toBase58() !== wallet.solanaAddress)
          throw new Error('Signing wallet mismatch')
        transaction.sign([keys.solana])
      }
      const signature = await connection.sendRawTransaction(signed.serialize(), { skipPreflight: false, maxRetries: 3 })
      const confirmation = await connection.confirmTransaction(signature, 'finalized')
      if (confirmation.value.err) throw new Error(`On-chain swap failed: ${signature}`)
      const proof = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })
      const status = proof.value[0]
      if (status?.err) throw new Error(`On-chain swap failed: ${signature}`)
      if (!status || (!status.confirmationStatus && status.confirmations !== null)) {
        throw new Error(`The trusted RPC has not confirmed the swap yet: ${signature}`)
      }
      done(`Solana Mainnet swap confirmed: ${signature}`)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Swap failed') }
    finally { setWorking(false) }
  }

  return <div className="modal-backdrop"><div className="modal"><button className="modal-x" onClick={close}><X/></button>
    <h2>Swap on Solana Mainnet</h2>
    <p>Jupiter Swap V2 provides a live quote and an executable order. PDAO Wallet signs locally and verifies the network receipt.</p>
    <div className="swap-direction">
      <button className={direction === 'SOL_USDC' ? 'active' : ''} onClick={() => { setDirection('SOL_USDC'); setQuote(undefined) }}>SOL → USDC</button>
      <button onClick={() => { setDirection(direction === 'SOL_USDC' ? 'USDC_SOL' : 'SOL_USDC'); setQuote(undefined) }}><ArrowDownUp/></button>
      <button className={direction === 'USDC_SOL' ? 'active' : ''} onClick={() => { setDirection('USDC_SOL'); setQuote(undefined) }}>USDC → SOL</button>
    </div>
    <label>Amount ({inputSymbol})<input inputMode="decimal" value={amount} onChange={(event) => { setAmount(event.target.value); setQuote(undefined) }}/></label>
    <label>Maximum slippage (basis points)<input inputMode="numeric" value={slippage} onChange={(event) => { setSlippage(event.target.value); setQuote(undefined) }}/></label>
    <button className="secondary full" onClick={getQuote} disabled={working}>Get live Mainnet quote</button>
    {quote?.outAmount && <div className="swap-quote">
      <small>YOU RECEIVE (ESTIMATED)</small>
      <strong>{fromUnits(quote.outAmount, outputDecimals)} {outputSymbol}</strong>
      <span>Router: {quote.router || 'Jupiter'} · Maximum slippage {slippage} bps</span>
    </div>}
    {error && <div className="form-error">{error}</div>}
    {quote?.outAmount && <button className="primary full" onClick={execute} disabled={working}>
      <ShieldCheck/> {working ? 'Signing and confirming…' : 'Confirm and execute swap'}
    </button>}
  </div></div>
}
