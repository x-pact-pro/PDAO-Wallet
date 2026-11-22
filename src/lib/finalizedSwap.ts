import { verifyAsync } from '@noble/ed25519'
import { Connection, PublicKey, type TokenBalance, type VersionedTransactionResponse } from '@solana/web3.js'
import bs58 from 'bs58'
import type { JupiterReceipt } from './jupiterOrder'

export type FinalizedSwap = {
  payer: string
  slot: string
  successful: boolean
  networkFee: string
  nativeChange: string
  tokenChanges: { mint: string; amount: string }[] | null
}

function exactAmount(units: bigint, decimals: number, signed = false) {
  const digits = (units < 0n ? -units : units).toString().padStart(decimals + 1, '0')
  const point = digits.length - decimals
  const fraction = digits.slice(point).replace(/0+$/, '')
  const sign = units < 0n ? '−' : signed && units > 0n ? '+' : ''
  return `${sign}${digits.slice(0, point)}${fraction ? `.${fraction}` : ''}`
}

function tokenChanges(payer: string, before?: TokenBalance[] | null, after?: TokenBalance[] | null) {
  if (!Array.isArray(before) || !Array.isArray(after)) return null
  const deltas = new Map<string, { units: bigint; decimals: number }>()
  for (const [rows, sign] of [[before, -1n], [after, 1n]] as const) {
    const indexes = new Set<number>()
    for (const row of rows) {
      if (!row.owner || !Number.isSafeInteger(row.accountIndex) || row.accountIndex < 0 || indexes.has(row.accountIndex)) return null
      indexes.add(row.accountIndex)
      if (row.owner !== payer) continue
      const { amount, decimals } = row.uiTokenAmount
      if (!/^(0|[1-9]\d{0,19})$/.test(amount) || BigInt(amount) >= (1n << 64n) ||
          !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null
      try { if (new PublicKey(row.mint).toBase58() !== row.mint) return null } catch { return null }
      const total = deltas.get(row.mint) ?? { units: 0n, decimals }
      if (total.decimals !== decimals) return null
      total.units += BigInt(amount) * sign
      deltas.set(row.mint, total)
    }
  }
  return [...deltas].filter(([, total]) => total.units !== 0n)
    .map(([mint, total]) => ({ mint, amount: exactAmount(total.units, total.decimals, true) }))
}

export async function inspectFinalizedSwap(receipt: JupiterReceipt, response: VersionedTransactionResponse | null): Promise<FinalizedSwap> {
  const message = response?.transaction.message
  const meta = response?.meta
  if (!response || !message || message.version !== 0 || !meta || response.transaction.signatures.length !== 1 ||
      response.transaction.signatures[0] !== receipt.signature || message.recentBlockhash !== receipt.blockhash ||
      message.header.numRequiredSignatures !== 1 || typeof response.slot !== 'bigint' || response.slot < 0n ||
      typeof meta.fee !== 'bigint' || meta.fee < 0n || typeof meta.preBalances[0] !== 'bigint' ||
      typeof meta.postBalances[0] !== 'bigint' || meta.preBalances[0] < 0n || meta.postBalances[0] < 0n ||
      meta.preBalances.length !== meta.postBalances.length || meta.err === undefined) {
    throw new Error('Finalized transaction details are unavailable for this receipt.')
  }
  const owner = message.staticAccountKeys[0]
  if (!owner || !await verifyAsync(bs58.decode(receipt.signature), message.serialize(), owner.toBytes(), { zip215: false }))
    throw new Error('The finalized message does not match the wallet signature.')
  return {
    payer: owner.toBase58(), slot: response.slot.toString(), successful: meta.err === null,
    networkFee: exactAmount(meta.fee, 9), nativeChange: exactAmount(meta.postBalances[0] - meta.preBalances[0], 9, true),
    tokenChanges: tokenChanges(owner.toBase58(), meta.preTokenBalances, meta.postTokenBalances),
  }
}

export async function readFinalizedSwap(receipt: JupiterReceipt, signal: AbortSignal) {
  const connection = new Connection('https://api.mainnet-beta.solana.com', {
    commitment: 'finalized', disableRetryOnRateLimit: true, fetch: (input, init) => fetch(input, { ...init, signal }),
  })
  const response = await connection.getTransaction(receipt.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 })
  signal.throwIfAborted()
  return inspectFinalizedSwap(receipt, response)
}
