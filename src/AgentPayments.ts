import { Connection, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js'
import { getSigningKeys, unlockWallet } from './crypto'
import { pinnedSolanaRpc } from './trustedEndpoints'
import type { WalletRecord } from './types'

const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const ASSOCIATED_TOKEN = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const MAINNET = new Set(['solana-mainnet', 'solana-mainnet-beta', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'])

type Data = Record<string, unknown>
function asObject(x: unknown): Data { return x && typeof x === 'object' && !Array.isArray(x) ? x as Data : {} }
function field(root: Data, names: string[]): string {
  for (const n of names) {
    const val = root[n]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return ''
}

export interface ExactUsdcIntent {
  jobId: string
  amountBaseUnits: string
  recipient: string
  network: 'solana-mainnet-beta'
  mint: string
  expiresAt: string
}

export interface PaymentApprovalDetails {
  title: string
  jobId: string
  amount: string
  recipient: string
  expiresAt: string
  network: 'Solana Mainnet'
  visibility: 'PUBLIC'
}

export function validJobId(value: string) { return /^[A-Za-z0-9_-]{1,64}$/.test(value) }

export function parseExactUsdcIntent(raw: unknown, jobId: string): ExactUsdcIntent {
  if (!validJobId(jobId)) throw new Error('Payment job ID has an invalid format')
  const top = asObject(raw)
  const nested = [top.payment_intent, top.paymentIntent, top.intent, top.payment, top.requirement]
    .map(asObject).find((x) => Object.keys(x).length) || top
  const details = asObject(nested.details)
  const reqs = Array.isArray(nested.accepts) && nested.accepts.length === 1 ? asObject(nested.accepts[0]) : {}
  const root = { ...top, ...nested, ...details, ...reqs }
  const network = field(root, ['network', 'chain', 'chainId', 'caip2'])
  if (!MAINNET.has(network)) throw new Error('Payment intent is not an explicitly supported Solana Mainnet USDC intent')
  const asset = field(root, ['mint', 'asset', 'tokenMint', 'token_mint', 'currency'])
  if (asset !== USDC.toBase58()) throw new Error('Payment intent must specify the exact verified Solana Mainnet USDC mint')
  const amount = field(root, ['amount_base_units', 'amountBaseUnits', 'maxAmountRequired', 'amountAtomic'])
  if (!/^\d+$/.test(amount) || BigInt(amount) <= 0n || BigInt(amount) > 18446744073709551615n) throw new Error('Payment intent must include exact USDC base units')
  const recipient = field(root, ['recipient_token_account', 'recipientTokenAccount', 'payTo', 'pay_to', 'recipient'])
  if (!recipient) throw new Error('Payment intent is missing its authenticated recipient')
  try { new PublicKey(recipient) } catch { throw new Error('Payment intent recipient is not a valid Solana address') }
  const expiresAt = field(root, ['expires_at', 'expiresAt', 'expiration', 'validUntil'])
  const validTime = Date.parse(expiresAt)
  if (!expiresAt || !Number.isFinite(validTime) || validTime <= Date.now() + 15000) throw new Error('Payment intent has expired or lacks a verifiable expiry')
  const declaredJob = field(root, ['job_id', 'jobId'])
  if (declaredJob && declaredJob !== jobId) throw new Error('Payment intent does not match the selected job')
  return { jobId, amountBaseUnits: amount, recipient, network: 'solana-mainnet-beta', mint: USDC.toBase58(), expiresAt }
}

function ata(owner: PublicKey) {
  return PublicKey.findProgramAddressSync([owner.toBytes(), TOKEN_PROGRAM.toBytes(), USDC.toBytes()], ASSOCIATED_TOKEN)[0]
}
function parsedToken(data: unknown): { mint: string; owner: string } | undefined {
  const parsed = asObject(asObject(data).parsed)
  const info = asObject(parsed.info)
  if (typeof info.mint !== 'string' || typeof info.owner !== 'string') return undefined
  return { mint: info.mint, owner: info.owner }
}

export async function signAndSettleJobUsdc(options: {
  wallet: WalletRecord
  secret?: string
  intent: ExactUsdcIntent
  approve: (details: PaymentApprovalDetails) => boolean | Promise<boolean>
  onBroadcast?: (signature: string) => void
}) {
  const { wallet, intent } = options
  if (Date.parse(intent.expiresAt) <= Date.now() + 15000) throw new Error('Payment intent is no longer fresh; obtain a new quote')
  const unlocked = await unlockWallet(wallet, options.secret || '')
  const signer = getSigningKeys(unlocked.mnemonic).solana
  if (signer.publicKey.toBase58() !== wallet.solanaAddress) throw new Error('Unlocked signer does not match this wallet')
  const connection = new Connection(pinnedSolanaRpc(window.PDAO_CONFIG.solanaRpc), 'confirmed')
  const senderAta = ata(signer.publicKey)
  const senderInfo = await connection.getParsedAccountInfo(senderAta, 'confirmed')
  const sender = parsedToken(senderInfo.value?.data)
  if (!sender || sender.mint !== USDC.toBase58() || sender.owner !== signer.publicKey.toBase58())
    throw new Error('A funded, verified USDC token account is required in this wallet')
  const balance = await connection.getTokenAccountBalance(senderAta, 'confirmed')
  if (balance.value.decimals !== 6 || BigInt(balance.value.amount) < BigInt(intent.amountBaseUnits))
    throw new Error('Insufficient USDC balance for this exact payment intent')
  const namedRecipient = new PublicKey(intent.recipient)
  const recipientInfo = await connection.getParsedAccountInfo(namedRecipient, 'confirmed')
  const parsedRecipient = parsedToken(recipientInfo.value?.data)
  const destination = parsedRecipient ? namedRecipient : ata(namedRecipient)
  const destinationInfo = parsedRecipient ? recipientInfo : await connection.getParsedAccountInfo(destination, 'confirmed')
  const destinationToken = parsedToken(destinationInfo.value?.data)
  if (!destinationToken || destinationToken.mint !== USDC.toBase58())
    throw new Error('Recipient USDC token account is missing or has an unexpected mint; no payment was sent')
  const units = BigInt(intent.amountBaseUnits)
  const data = new Uint8Array(10)
  data[0] = 12 // SPL Token TransferChecked
  new DataView(data.buffer).setBigUint64(1, units, true)
  data[9] = 6 // USDC Mainnet decimals
  const ix = new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: senderAta, isSigner: false, isWritable: true },
      { pubkey: USDC, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: signer.publicKey, isSigner: true, isWritable: false },
    ],
    data: data as TransactionInstruction['data'],
  })
  const blockhash = await connection.getLatestBlockhash('confirmed')
  const tx = new Transaction({ feePayer: signer.publicKey, recentBlockhash: blockhash.blockhash }).add(ix)
  // Simulate the UNSIGNED transaction. A signed payload must not reach an RPC
  // endpoint before the wallet owner explicitly approves its broadcast.
  const simulation = await connection.simulateTransaction(tx)
  if (simulation.value.err) throw new Error('Solana Mainnet simulation rejected this transfer; no funds were sent')
  if (!(await options.approve({
    title: 'Approve exact Mainnet payment',
    jobId: intent.jobId,
    amount: (Number(units) / 1000000).toFixed(6) + ' USDC',
    recipient: destination.toBase58(),
    expiresAt: intent.expiresAt,
    network: 'Solana Mainnet',
    visibility: 'PUBLIC',
  }))) throw new Error('Payment canceled before broadcasting')
  if (Date.parse(intent.expiresAt) <= Date.now()) throw new Error('Quote expired before broadcast')
  // Sign the exact inspected and user-approved payload only after explicit consent.
  tx.sign(signer)
  const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false })
  // Record the signature immediately: if confirmation times out, this payment must not be replayed.
  options.onBroadcast?.(signature)
  const confirmation = await connection.confirmTransaction({ signature, ...blockhash }, 'finalized')
  if (confirmation.value.err) throw new Error('Transfer submitted but failed confirmation. Check signature: ' + signature)
  return signature
}
