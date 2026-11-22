import { registerPlugin } from '@capacitor/core'
import { verifyAsync } from '@noble/ed25519'
import { SolanaSignMessage, SolanaSignTransaction, type SolanaSignMessageFeature, type SolanaSignTransactionFeature, type SolanaTransactionVersion } from '@solana/wallet-standard-features'
import type { Wallet, WalletAccount } from '@wallet-standard/base'
import {
  StandardConnect, StandardDisconnect, StandardEvents,
  type StandardConnectFeature, type StandardDisconnectFeature, type StandardEventsFeature, type StandardEventsListeners,
} from '@wallet-standard/features'
import bs58 from 'bs58'

const nativeMobileWallet = registerPlugin<{
  status(): Promise<{ available: boolean }>
  connect(): Promise<{ accounts: { publicKey: string; canSign: boolean; canSignMessage: boolean }[]; versions: SolanaTransactionVersion[] }>
  cancel(): Promise<void>
  signTransaction(options: { account: string; transaction: string }): Promise<{ signedTransaction: string }>
  signMessage(options: { account: string; message: string }): Promise<{ signature: string }>
}>('NativeMobileWallet')

const chain = 'solana:mainnet'
const chains = [chain] as const
const icon = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHJlY3QgeD0iNiIgeT0iMiIgd2lkdGg9IjEyIiBoZWlnaHQ9IjIwIiByeD0iMyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjNzRlN2NiIiBzdHJva2Utd2lkdGg9IjIiLz48cGF0aCBkPSJNMTAgMThoNCIgc3Ryb2tlPSIjNzRlN2NiIiBzdHJva2Utd2lkdGg9IjIiLz48L3N2Zz4='
const toBytes = (base64: string) => Uint8Array.from(atob(base64), character => character.charCodeAt(0))
const toBase64 = (bytes: ArrayLike<number>) => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))

export async function makeNativeMobileWallet(): Promise<Wallet | undefined> {
  if (!(await nativeMobileWallet.status()).available) return

  let accounts: readonly WalletAccount[] = Object.freeze([])
  let versions: readonly SolanaTransactionVersion[] = []
  let generation = 0
  let pending = false
  const listeners = new Set<StandardEventsListeners['change']>()
  const setAccounts = (value: readonly WalletAccount[]) => {
    accounts = Object.freeze(value)
    for (const listener of listeners) listener({ accounts, features: wallet.features })
  }
  const run = async <T>(request: () => Promise<T>): Promise<T> => {
    if (pending) throw Object.assign(new Error('Wallet request already in progress.'), { code: 'ERROR_ASSOCIATION_PENDING' })
    pending = true
    const started = generation
    try {
      const result = await request()
      if (started !== generation) throw Object.assign(new Error('Wallet session changed.'), { code: 'ERROR_ASSOCIATION_CANCELLED' })
      return result
    } finally {
      pending = false
    }
  }
  const sign: SolanaSignTransactionFeature[typeof SolanaSignTransaction]['signTransaction'] = async (...inputs) => {
    const [input] = inputs
    if (inputs.length !== 1 || !accounts.includes(input.account) || !input.account.features.includes(SolanaSignTransaction) ||
        (input.chain && input.chain !== chain) || input.transaction.length === 0 || input.transaction.length > 1232) {
      throw new Error('The selected Solana account cannot sign this transaction.')
    }
    const result = await run(() => nativeMobileWallet.signTransaction({
      account: toBase64(input.account.publicKey),
      transaction: toBase64(input.transaction),
    }))
    return [{ signedTransaction: toBytes(result.signedTransaction) }]
  }
  const signMessage: SolanaSignMessageFeature[typeof SolanaSignMessage]['signMessage'] = async (...inputs) => {
    const [input] = inputs
    if (inputs.length !== 1 || !accounts.includes(input.account) || !input.account.features.includes(SolanaSignMessage) ||
        input.message.length === 0 || input.message.length > 65_536) {
      throw new Error('The selected Solana account cannot sign this message.')
    }
    return run(async () => {
      const message = input.message.slice()
      const publicKey = Uint8Array.from(input.account.publicKey)
      const result = await nativeMobileWallet.signMessage({ account: toBase64(publicKey), message: toBase64(message) })
      const signature = toBytes(result.signature)
      if (signature.length !== 64 || !await verifyAsync(signature, message, publicKey, { zip215: false })) {
        throw new Error('The wallet returned an invalid signature for the selected Solana account and message.')
      }
      return [{ signedMessage: message, signature, signatureType: 'ed25519' }]
    })
  }
  const features: StandardConnectFeature & StandardDisconnectFeature & StandardEventsFeature = {
    [StandardConnect]: {
      version: '1.0.0',
      async connect(input) {
        if (!input?.silent) {
          const result = await run(() => nativeMobileWallet.connect())
          const authorized: WalletAccount[] = []
          const seen = new Set<string>()
          versions = result.versions.filter(version => version === 'legacy' || version === 0)
          for (const candidate of result.accounts) {
            const publicKey = toBytes(candidate.publicKey)
            if (publicKey.length !== 32) continue
            const address = bs58.encode(publicKey)
            if (seen.has(address)) continue
            seen.add(address)
            const supported: (typeof SolanaSignTransaction | typeof SolanaSignMessage)[] = []
            if (candidate.canSign && versions.length) supported.push(SolanaSignTransaction)
            if (candidate.canSignMessage) supported.push(SolanaSignMessage)
            authorized.push(Object.freeze({
              address,
              get publicKey() { return publicKey.slice() },
              chains,
              features: Object.freeze(supported),
            }))
          }
          setAccounts(authorized)
        }
        return { accounts }
      },
    },
    [StandardDisconnect]: {
      version: '1.0.0',
      async disconnect() {
        generation++
        versions = []
        setAccounts([])
        if (pending) await nativeMobileWallet.cancel()
      },
    },
    [StandardEvents]: {
      version: '1.0.0',
      on(_, listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
  }
  const wallet: Wallet = {
    version: '1.0.0',
    name: 'Mobile Wallet Adapter',
    icon,
    chains,
    get accounts() { return accounts },
    get features() {
      const exposed: { [Feature in typeof SolanaSignTransaction | typeof SolanaSignMessage]?: (SolanaSignTransactionFeature & SolanaSignMessageFeature)[Feature] } = {}
      if (accounts.some(account => account.features.includes(SolanaSignTransaction))) {
        exposed[SolanaSignTransaction] = { version: '1.0.0', supportedTransactionVersions: [...versions], signTransaction: sign }
      }
      if (accounts.some(account => account.features.includes(SolanaSignMessage))) {
        exposed[SolanaSignMessage] = { version: '1.0.0', signMessage }
      }
      return { ...features, ...exposed }
    },
  }
  return wallet
}
