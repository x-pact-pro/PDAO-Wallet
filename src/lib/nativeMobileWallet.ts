import { registerPlugin } from '@capacitor/core'
import { verifyAsync } from '@noble/ed25519'
import { SolanaSignMessage, SolanaSignTransaction, type SolanaSignMessageFeature, type SolanaSignTransactionFeature, type SolanaTransactionVersion } from '@solana/wallet-standard-features'
import type { Wallet, WalletAccount } from '@wallet-standard/base'
import {
  StandardConnect, StandardDisconnect, StandardEvents,
  type StandardConnectFeature, type StandardDisconnectFeature, type StandardEventsFeature, type StandardEventsListeners,
} from '@wallet-standard/features'
import bs58 from 'bs58'

const names = {
  'ag.jup.jupiter.android': 'Jupiter',
  'app.phantom': 'Phantom',
  'com.solflare.mobile': 'Solflare',
} as const
export type NativeMobileWalletPackage = keyof typeof names
export type NativeMobileWalletProvider = Readonly<{ packageName: NativeMobileWalletPackage; name: string }>
const stages = ['launch', 'association', 'authorize', 'capabilities', 'sign'] as const
type NativeMobileWalletStage = typeof stages[number]
const failureMessages = {
  ERROR_WALLET_NOT_FOUND: 'Install a compatible Solana wallet in the same Android profile as PrivateDAO Wallet.',
  ERROR_MWA_ASSOCIATION: 'The wallet did not establish a secure Mobile Wallet Adapter session. Open and unlock the wallet, then retry.',
  ERROR_AUTHORIZATION_FAILED: 'The wallet did not authorize access. Review its approval or app verification screen.',
  ERROR_MWA_CHAIN: 'The wallet did not return a Solana mainnet account.',
  ERROR_MWA_RESPONSE: 'The wallet returned an invalid Mobile Wallet Adapter response. Update the wallet and retry.',
  ERROR_WALLET_CAPABILITIES: 'The wallet did not confirm support for this signing method.',
  ERROR_ANDROID_IDENTITY: 'The wallet requires Android app identity verification.',
  ERROR_SESSION_TIMEOUT: 'The wallet did not respond in time. Open and unlock it, then retry.',
  ERROR_SESSION_CLOSED: 'The wallet connection closed before it returned a result.',
  ERROR_ASSOCIATION_CANCELLED: 'The wallet request was cancelled.',
  ERROR_ASSOCIATION_PENDING: 'A wallet request is already pending.',
  ERROR_LOOPBACK_ACCESS_BLOCKED: 'Android local wallet transport is unavailable.',
  ERROR_ACCOUNT_CHANGED: 'The wallet did not approve the selected account for this request.',
  ERROR_INVALID_PAYLOAD: 'The wallet request contains an invalid payload or account.',
} as const
type NativeMobileWalletFailureCode = keyof typeof failureMessages
type NativeMobileWalletTarget = { packageName?: NativeMobileWalletPackage; requestId: string }

const nativeMobileWallet = registerPlugin<{
  status(): Promise<{ available: boolean; providers?: readonly { packageName: string }[] }>
  connect(target: NativeMobileWalletTarget): Promise<{ accounts: { publicKey: string; canSign: boolean; canSignMessage: boolean }[]; versions: SolanaTransactionVersion[] }>
  cancel(target: NativeMobileWalletTarget): Promise<void>
  signTransaction(options: { account: string; transaction: string } & NativeMobileWalletTarget): Promise<{ signedTransaction: string }>
  signMessage(options: { account: string; message: string } & NativeMobileWalletTarget): Promise<{ signature: string }>
}>('NativeMobileWallet')

const chain = 'solana:mainnet'
const chains = [chain] as const
const icon = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHJlY3QgeD0iNiIgeT0iMiIgd2lkdGg9IjEyIiBoZWlnaHQ9IjIwIiByeD0iMyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjNzRlN2NiIiBzdHJva2Utd2lkdGg9IjIiLz48cGF0aCBkPSJNMTAgMThoNCIgc3Ryb2tlPSIjNzRlN2NiIiBzdHJva2Utd2lkdGg9IjIiLz48L3N2Zz4='
const toBytes = (base64: string) => Uint8Array.from(atob(base64), character => character.charCodeAt(0))
const toBase64 = (bytes: ArrayLike<number>) => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))

function recognizedProviders(status: Awaited<ReturnType<typeof nativeMobileWallet.status>>): NativeMobileWalletProvider[] {
  if (!status.available) return []
  const installed = new Set(status.providers?.map(provider => provider.packageName))
  return (Object.keys(names) as NativeMobileWalletPackage[])
    .filter(packageName => installed.has(packageName))
    .map(packageName => ({ packageName, name: names[packageName] }))
}

export async function getNativeMobileWalletProviders(): Promise<readonly NativeMobileWalletProvider[]> {
  return recognizedProviders(await nativeMobileWallet.status())
}

export function nativeMobileWalletFailure(reason: unknown): {
  code: NativeMobileWalletFailureCode; stage?: NativeMobileWalletStage; message: string
} | undefined {
  for (let depth = 0; depth < 5 && reason && typeof reason === 'object'; depth++) {
    const { code, data, cause } = reason as { code?: unknown; data?: { stage?: unknown }; cause?: unknown }
    if (typeof code === 'string' && Object.hasOwn(failureMessages, code)) {
      const failure = code as NativeMobileWalletFailureCode
      const stage = stages.find(value => value === data?.stage)
      return { code: failure, ...(stage && { stage }), message: failureMessages[failure] }
    }
    reason = cause
  }
}

export async function makeNativeMobileWallet(packageName?: NativeMobileWalletPackage): Promise<Wallet | undefined> {
  const status = await nativeMobileWallet.status()
  if (packageName ? !recognizedProviders(status).some(provider => provider.packageName === packageName) : !status.available) return
  let accounts: readonly WalletAccount[] = Object.freeze([])
  let versions: readonly SolanaTransactionVersion[] = []
  let generation = 0
  let pending: NativeMobileWalletTarget | undefined
  const listeners = new Set<StandardEventsListeners['change']>()
  const setAccounts = (value: readonly WalletAccount[]) => {
    accounts = Object.freeze(value)
    for (const listener of listeners) listener({ accounts, features: wallet.features })
  }
  const run = async <T>(request: (target: NativeMobileWalletTarget) => Promise<T>): Promise<T> => {
    if (pending) throw Object.assign(new Error('Wallet request already in progress.'), { code: 'ERROR_ASSOCIATION_PENDING' })
    const target = { ...(packageName && { packageName }), requestId: crypto.randomUUID() }
    pending = target
    const started = generation
    try {
      const result = await request(target)
      if (started !== generation) throw Object.assign(new Error('Wallet session changed.'), { code: 'ERROR_ASSOCIATION_CANCELLED' })
      return result
    } finally {
      pending = undefined
    }
  }
  const sign: SolanaSignTransactionFeature[typeof SolanaSignTransaction]['signTransaction'] = async (...inputs) => {
    const [input] = inputs
    if (inputs.length !== 1 || !accounts.includes(input.account) || !input.account.features.includes(SolanaSignTransaction) ||
        (input.chain && input.chain !== chain) || input.transaction.length === 0 || input.transaction.length > 1232) {
      throw new Error('The selected Solana account cannot sign this transaction.')
    }
    const result = await run(target => nativeMobileWallet.signTransaction({
      ...target,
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
    return run(async target => {
      const message = input.message.slice()
      const publicKey = Uint8Array.from(input.account.publicKey)
      const result = await nativeMobileWallet.signMessage({ ...target, account: toBase64(publicKey), message: toBase64(message) })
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
          const result = await run(target => nativeMobileWallet.connect(target))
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
        if (pending) await nativeMobileWallet.cancel(pending)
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
    name: packageName ? names[packageName] : 'Mobile Wallet Adapter',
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
