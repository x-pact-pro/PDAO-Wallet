import { getPublicKeyAsync, signAsync } from '@noble/ed25519'
import { SolanaSignMessage, SolanaSignTransaction, type SolanaSignMessageFeature, type SolanaSignTransactionFeature } from '@solana/wallet-standard-features'
import { StandardConnect, StandardDisconnect, StandardEvents, type StandardConnectFeature, type StandardDisconnectFeature, type StandardEventsFeature } from '@wallet-standard/features'
import { beforeEach, expect, it, vi } from 'vitest'
import { connectSolanaWallet } from './externalWallets'
import { getNativeMobileWalletProviders, makeNativeMobileWallet, nativeMobileWalletFailure } from './nativeMobileWallet'

const bridge = vi.hoisted(() => ({ status: vi.fn(), connect: vi.fn(), cancel: vi.fn(), signTransaction: vi.fn(), signMessage: vi.fn() }))
vi.mock('@capacitor/core', () => ({ registerPlugin: () => bridge }))

const chain = 'solana:mainnet'
const publicKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
const approval = { accounts: [{ publicKey, canSign: true }], versions: ['legacy', 0] }

beforeEach(() => {
  vi.resetAllMocks()
  bridge.status.mockResolvedValue({ available: true })
  bridge.connect.mockResolvedValue(approval)
})

it('does not create a provider unless the native transport is available', async () => {
  bridge.status.mockResolvedValue({ available: false })
  await expect(makeNativeMobileWallet()).resolves.toBeUndefined()
  expect(bridge.connect).not.toHaveBeenCalled()
})

it('requires explicit approval and returns only a public account through Wallet Standard', async () => {
  const wallet = (await makeNativeMobileWallet())!
  const onChange = vi.fn()
  const off = (wallet.features as StandardEventsFeature)[StandardEvents].on('change', onChange)
  const connect = (wallet.features as StandardConnectFeature)[StandardConnect].connect
  await expect(connect({ silent: true })).resolves.toEqual({ accounts: [] })
  expect(bridge.connect).not.toHaveBeenCalled()
  expect(wallet.features[SolanaSignTransaction]).toBeUndefined()
  const connected = await connectSolanaWallet(wallet)
  expect(connected.address).toBe('11111111111111111111111111111111')
  expect(connected.account.publicKey).toEqual(new Uint8Array(32))
  expect(connected.account.chains).toEqual([chain])
  expect(onChange).toHaveBeenCalledOnce()
  expect(bridge.signTransaction).not.toHaveBeenCalled()
  expect(bridge.signMessage).not.toHaveBeenCalled()
  off()
})

it('keeps a chooser request pending until the native result and supports cancel/retry without a second launch', async () => {
  const wallet = (await makeNativeMobileWallet())!
  let reject!: (error: Error) => void
  bridge.connect.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
  const first = connectSolanaWallet(wallet)
  await expect(connectSolanaWallet(wallet)).rejects.toThrow('pending request')
  expect(bridge.connect).toHaveBeenCalledOnce()
  expect(wallet.accounts).toEqual([])
  const cancellation = expect(first).rejects.toThrow('declined or cancelled')
  reject(Object.assign(new Error(), { code: 'ERROR_ASSOCIATION_CANCELLED' }))
  await cancellation
  await expect(connectSolanaWallet(wallet)).resolves.toMatchObject({ chain: 'solana', solanaChain: chain })
  expect(bridge.connect).toHaveBeenCalledTimes(2)
})

it('discards a late public authorization on disconnect and never opens signing for a stale account', async () => {
  const wallet = (await makeNativeMobileWallet())!
  const { account } = await connectSolanaWallet(wallet)
  const signing = (wallet.features as SolanaSignTransactionFeature)[SolanaSignTransaction]
  const disconnect = (wallet.features as StandardDisconnectFeature)[StandardDisconnect].disconnect
  let resolve!: (value: typeof approval) => void
  bridge.connect.mockImplementationOnce(() => new Promise(approve => { resolve = approve }))
  const pending = expect(connectSolanaWallet(wallet)).rejects.toThrow('declined or cancelled')
  await disconnect()
  resolve(approval)
  await pending
  await expect(signing.signTransaction({ account, chain, transaction: new Uint8Array([1]) })).rejects.toThrow('cannot sign')
  expect(bridge.cancel).toHaveBeenCalledOnce()
  expect(bridge.signTransaction).not.toHaveBeenCalled()
  expect(wallet.accounts).toEqual([])
})

it('does not expose sign-only for a wallet that cannot provide it', async () => {
  bridge.connect.mockResolvedValue({ accounts: [{ publicKey, canSign: false }], versions: [] })
  const wallet = (await makeNativeMobileWallet())!
  const { account } = await connectSolanaWallet(wallet)
  expect(account.features).toEqual([])
  expect(wallet.features[SolanaSignTransaction]).toBeUndefined()
  expect(wallet.features[SolanaSignMessage]).toBeUndefined()
})

it('verifies a detached signature over the exact original message and authorized public key', async () => {
  const fixtureKey = new Uint8Array(32).fill(1)
  const encode = (value: Uint8Array) => btoa(String.fromCharCode(...value))
  const authorizedKey = encode(await getPublicKeyAsync(fixtureKey))
  const message = new Uint8Array([65, 66, 67])
  const valid = await signAsync(message, fixtureKey)
  bridge.connect.mockResolvedValue({ accounts: [{ publicKey: authorizedKey, canSign: false, canSignMessage: true }], versions: [] })
  bridge.signMessage.mockResolvedValueOnce({ signature: encode(valid) })
    .mockResolvedValueOnce({ signature: encode(await signAsync(new Uint8Array([65, 66]), fixtureKey)) })
    .mockResolvedValueOnce({ signature: encode(await signAsync(message, new Uint8Array(32).fill(2))) })
    .mockResolvedValueOnce({ signature: encode(valid.slice(1)) })
  const wallet = (await makeNativeMobileWallet())!
  const { account } = await connectSolanaWallet(wallet)
  const { signMessage } = (wallet.features as SolanaSignMessageFeature)[SolanaSignMessage]
  expect(wallet.features[SolanaSignTransaction]).toBeUndefined()
  await expect(signMessage({ account, message })).resolves.toEqual([{ signedMessage: message, signature: valid, signatureType: 'ed25519' }])
  expect(bridge.signMessage).toHaveBeenCalledWith({ requestId: expect.any(String), account: authorizedKey, message: 'QUJD' })
  await expect(signMessage({ account, message })).rejects.toThrow('invalid signature')
  await expect(signMessage({ account, message })).rejects.toThrow('invalid signature')
  await expect(signMessage({ account, message })).rejects.toThrow('invalid signature')
})

it('enumerates known MWA handlers from the active profile and scopes connect, sign and cancel to the selected package', async () => {
  bridge.status.mockResolvedValue({
    available: true,
    providers: [
      { packageName: 'com.solflare.mobile', name: 'untrusted label' },
      { packageName: 'com.solflare.mobile' },
      { packageName: 'app.phantom' },
      { packageName: 'ag.jup.jupiter.android' },
      { packageName: 'invalid.example.wallet' },
    ],
  })
  await expect(getNativeMobileWalletProviders()).resolves.toEqual([
    { packageName: 'ag.jup.jupiter.android', name: 'Jupiter' },
    { packageName: 'app.phantom', name: 'Phantom' },
    { packageName: 'com.solflare.mobile', name: 'Solflare' },
  ])
  const wallet = (await makeNativeMobileWallet('com.solflare.mobile'))!
  expect(wallet.name).toBe('Solflare')
  const { account } = await connectSolanaWallet(wallet)
  const { signTransaction } = (wallet.features as SolanaSignTransactionFeature)[SolanaSignTransaction]
  bridge.signTransaction.mockResolvedValueOnce({ signedTransaction: 'AQ==' })
  await signTransaction({ account, transaction: new Uint8Array([1]), chain })
  expect(bridge.signTransaction).toHaveBeenCalledWith({
    packageName: 'com.solflare.mobile', requestId: expect.any(String), account: publicKey, transaction: 'AQ==',
  })
  let resolve!: (value: typeof approval) => void
  bridge.connect.mockImplementationOnce(() => new Promise(approve => { resolve = approve }))
  const pending = expect(connectSolanaWallet(wallet)).rejects.toThrow('declined or cancelled')
  const namedRequest = bridge.connect.mock.lastCall?.[0]
  expect(namedRequest).toEqual({ packageName: 'com.solflare.mobile', requestId: expect.any(String) })
  expect(namedRequest.requestId).not.toBe(bridge.connect.mock.calls[0][0].requestId)
  await (wallet.features as StandardDisconnectFeature)[StandardDisconnect].disconnect()
  expect(bridge.cancel).toHaveBeenCalledWith(namedRequest)
  resolve(approval)
  await pending
})

it('does not offer or launch a wallet absent from the active Android profile', async () => {
  bridge.status.mockResolvedValueOnce({ available: false, providers: [] })
  await expect(getNativeMobileWalletProviders()).resolves.toEqual([])
  bridge.status.mockResolvedValueOnce({ available: true, providers: [{ packageName: 'app.phantom' }] })
  await expect(makeNativeMobileWallet('com.solflare.mobile')).resolves.toBeUndefined()
  expect(bridge.connect).not.toHaveBeenCalled()
  expect(nativeMobileWalletFailure({ code: 'ERROR_WALLET_NOT_FOUND' })?.message).toMatch(/same Android profile/)
})

it('recovers the bridge stage through a wrapped error without exposing wallet response data', async () => {
  const wallet = (await makeNativeMobileWallet())!
  bridge.connect.mockRejectedValueOnce({
    code: 'ERROR_AUTHORIZATION_FAILED', data: { stage: 'authorize', auth_token: 'ignore' },
  })
  const error: unknown = await connectSolanaWallet(wallet).catch(reason => reason)
  expect(nativeMobileWalletFailure(error)).toEqual({
    code: 'ERROR_AUTHORIZATION_FAILED', stage: 'authorize',
    message: 'The wallet did not authorize access. Review its approval or app verification screen.',
  })
  expect(nativeMobileWalletFailure({ code: 'constructor', data: { stage: 'launch' } })).toBeUndefined()
  expect(nativeMobileWalletFailure({ code: 'ERROR_SESSION_CLOSED', data: { stage: 'arbitrary' } })).not.toHaveProperty('stage')
})
