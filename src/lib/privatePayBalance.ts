import { verifyAsync } from '@noble/ed25519'
import { SolanaSignMessage, type SolanaSignMessageFeature } from '@solana/wallet-standard-features'
import bs58 from 'bs58'
import type { ConnectedExternalWallet } from './externalWallets.ts'
import { PRIVATEPAY_ORIGIN, PRIVATEPAY_RESOURCE, PRIVATEPAY_USDC, address, encodeBase64, formatUsdc, object } from './privatepay.ts'

export const privatePayFundingUrl = `${PRIVATEPAY_RESOURCE}#privatepay-shield`

export type BalanceChallenge = Readonly<{
  wallet: string
  cluster: 'mainnet-private'
  message: string
  expiresAt: number
}>
export type BalanceWallet = Extract<ConnectedExternalWallet, { chain: 'solana' }>
const readWindowMs = 5 * 60_000
const clockSkewMs = 30_000

// MagicBlock's private TEE signs in with this exact three-line UTF-8 message.
// Its Payments API also issues a MOCK-prefixed fallback on ordinary RPCs.
function issuedAt(message: string, wallet: string): number {
  if (message.startsWith('MOCK:')) throw new Error('The Exchange could not obtain a private balance login from MagicBlock.')
  const timestamp = message.split('\n')[1]?.slice('Timestamp: '.length)
  if (!timestamp || !/^\d{10}$/.test(timestamp) || address(wallet) !== wallet ||
    message !== `Login to Query Filtering Service\nTimestamp: ${timestamp}\nUser: ${wallet}`) {
    throw new Error('The MagicBlock login message does not match the selected wallet and expected challenge format.')
  }
  return Number(timestamp) * 1000
}

export function privatePayBalanceMessage(proof: BalanceChallenge, wallet: string, now = Date.now()): Uint8Array {
  if (proof.wallet !== wallet || proof.cluster !== 'mainnet-private') {
    throw new Error('The protected balance challenge belongs to another wallet or network.')
  }
  const issued = issuedAt(proof.message, wallet)
  if (!Number.isFinite(proof.expiresAt) || issued > now + clockSkewMs || now >= Math.min(proof.expiresAt, issued + readWindowMs)) {
    throw new Error('The balance challenge is outside its review window. Request a fresh challenge and check your device clock.')
  }
  return new TextEncoder().encode(proof.message)
}

function balanceAccount(connected: BalanceWallet, wallet: string) {
  if (connected.address !== wallet || connected.account.address !== wallet || !connected.wallet.chains.includes('solana:mainnet') ||
    (connected.solanaChain && connected.solanaChain !== 'solana:mainnet')) return undefined
  return connected.wallet.accounts.find(account => account.address === wallet && bs58.encode(Uint8Array.from(account.publicKey)) === wallet &&
    account.chains.includes('solana:mainnet') && account.features.includes(SolanaSignMessage))
}

export function supportsBalanceRead(connected: BalanceWallet): boolean {
  const feature = (connected.wallet.features as Partial<SolanaSignMessageFeature>)[SolanaSignMessage]
  return Boolean(balanceAccount(connected, connected.address) && typeof feature?.signMessage === 'function')
}

export async function signExternalBalanceChallenge(connected: BalanceWallet, proof: BalanceChallenge, signal: AbortSignal) {
  signal.throwIfAborted()
  const message = privatePayBalanceMessage(proof, connected.address)
  const account = balanceAccount(connected, proof.wallet)
  const feature = (connected.wallet.features as Partial<SolanaSignMessageFeature>)[SolanaSignMessage]
  if (!account || !feature?.signMessage) throw new Error('Connect the selected Mainnet account with a wallet that supports message signing.')
  const results = await feature.signMessage({ account, message: message.slice() })
  signal.throwIfAborted()
  const result = results[0]
  if (!balanceAccount(connected, proof.wallet) || results.length !== 1 || !result ||
    (result.signatureType && result.signatureType !== 'ed25519') || result.signedMessage?.length !== message.length ||
    !message.every((byte, index) => byte === result.signedMessage[index])) {
    throw new Error('The browser wallet changed the account or balance message.')
  }
  return result.signature.slice()
}

export function originalFundingSignature(input: string): string {
  const signature = input.trim()
  if (!/^[1-9A-HJ-NP-Za-km-z]{80,88}$/.test(signature) || bs58.decode(signature).length !== 64) {
    throw new Error('Enter the original Solana transaction signature shown by the Exchange or funding wallet.')
  }
  return signature
}

export function createPrivatePayBalanceClient(fetchImpl: typeof fetch = fetch, timeoutMs = 20_000) {
  async function request(path: string, signal: AbortSignal, payload?: Record<string, string>) {
    const deadline = AbortSignal.timeout(timeoutMs)
    const bounded = AbortSignal.any([signal, deadline])
    bounded.throwIfAborted()
    try {
      const response = await fetchImpl(`${PRIVATEPAY_ORIGIN}/api/privatepay/${path}`, {
        method: payload ? 'POST' : 'GET', headers: payload ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
        body: payload ? JSON.stringify(payload) : undefined, signal: bounded, cache: 'no-store',
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      })
      if (response.status !== 200) {
        const failure = object(await response.json().catch(() => ({})))
        if (failure.code === 'PRIVATEPAY_AUTH_LOGIN_REJECTED') {
          if (failure.provider_error_code === 'RPC_ERROR') {
            throw new Error('The private balance service could not verify this read. No transaction or payment was sent. Try again later; do not deposit again to troubleshoot.')
          }
          throw new Error('MagicBlock rejected the signed read-only login. The wallet did not submit a transaction; check the selected account and try the balance read again.')
        }
        if (failure.code === 'PRIVATEPAY_PRIVATE_BALANCE_REJECTED') {
          throw new Error('MagicBlock denied the protected balance read after login. Check this same account’s Shielded USDC in MagicBlock One. No deposit or payment was sent; do not deposit again to troubleshoot this read.')
        }
        if (response.status === 422 && payload) {
          throw new Error('MagicBlock could not read this wallet’s existing shielded USDC account. No deposit or payment was sent; check the same account in MagicBlock One.')
        }
        throw new Error(`The Exchange could not complete this read (HTTP ${response.status}).`)
      }
      const data = object(await response.json())
      bounded.throwIfAborted()
      return data
    } catch (error) {
      signal.throwIfAborted()
      if (deadline.aborted) throw new Error(payload || path.startsWith('private-auth-challenge?')
        ? 'The balance read timed out. You can request it again.'
        : 'The funding status check timed out. Check the same funding signature again.')
      throw error
    }
  }
  return {
    async challenge(wallet: string, signal: AbortSignal): Promise<BalanceChallenge> {
      const data = await request(`private-auth-challenge?wallet=${encodeURIComponent(address(wallet))}`, signal)
      if (data.wallet !== wallet || data.cluster !== 'mainnet-private' ||
        data.authorization_purpose !== 'read_shielded_balance' || data.requires_wallet_message_signature !== true ||
        data.payment_requires_separate_transaction_signature !== true || typeof data.message !== 'string' ||
        data.challenge !== data.message || (data.expires_at !== null && typeof data.expires_at !== 'string')) {
        throw new Error('The Exchange challenge does not match this protected balance read.')
      }
      const expiresAt = issuedAt(data.message, wallet) + readWindowMs
      const proof = Object.freeze({ wallet, cluster: data.cluster, message: data.message,
        expiresAt: typeof data.expires_at === 'string' ? Math.min(expiresAt, Date.parse(data.expires_at)) : expiresAt })
      privatePayBalanceMessage(proof, wallet)
      return proof
    },
    async read(wallet: string, proof: BalanceChallenge, sign: (proof: BalanceChallenge, signal: AbortSignal) => Promise<Uint8Array>, signal: AbortSignal) {
      signal.throwIfAborted()
      const message = privatePayBalanceMessage(proof, wallet)
      const signature = await sign(proof, signal)
      signal.throwIfAborted()
      if (!(signature instanceof Uint8Array) || signature.length !== 64 || !await verifyAsync(signature, message, bs58.decode(wallet), { zip215: false })) {
        throw new Error('The balance signature does not verify for the selected wallet.')
      }
      privatePayBalanceMessage(proof, wallet)
      const data = await request('private-balance', signal, { wallet, challenge: proof.message, signature: encodeBase64(signature) })
      const amount = data.amount_base_units
      if (data.authenticated !== true || data.wallet !== wallet || data.mint !== PRIVATEPAY_USDC ||
        data.cluster !== proof.cluster || data.location !== 'ephemeral' || data.source !== 'magicblock_wallet_authorized_private_balance' ||
        data.payment_requires_separate_transaction_signature !== true || typeof amount !== 'string' ||
        !/^(0|[1-9]\d{0,19})$/.test(amount) || BigInt(amount) > 0xffffffffffffffffn || data.amount_usdc !== formatUsdc(amount)) {
        throw new Error('The Exchange did not verify the protected USDC balance for this wallet.')
      }
      return formatUsdc(amount)
    },
    async fundingStatus(original: string, signal: AbortSignal) {
      const signature = originalFundingSignature(original)
      const data = await request(`deposit-status?signature=${signature}`, signal)
      if (data.signature !== signature || data.read_only !== true || typeof data.found !== 'boolean' ||
        typeof data.failed !== 'boolean' || typeof data.finalized !== 'boolean') throw new Error('Funding status did not match the original signature.')
      if (!data.found && !data.failed && !data.finalized && data.slot === null && data.confirmation_status === null) return 'unseen'
      if (!data.found || typeof data.slot !== 'number' || !Number.isSafeInteger(data.slot) || data.slot < 0 ||
        ![null, 'processed', 'confirmed', 'finalized'].some(value => value === data.confirmation_status) ||
        data.finalized !== (data.confirmation_status === 'finalized' && !data.failed)) {
        throw new Error('The Exchange returned inconsistent finality for the original signature.')
      }
      if (data.confirmation_status !== 'finalized') return 'pending'
      return data.failed ? 'failed' : 'finalized'
    },
  }
}
