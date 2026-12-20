import { getPublicKeyAsync, signAsync, verifyAsync } from '@noble/ed25519'
import bs58 from 'bs58'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import PrivatePayBalance from '../PrivatePayBalance'
import history from '../../scripts/fixtures/spr-indexed-history.json'
import { PRIVATEPAY_ORIGIN, PRIVATEPAY_USDC, encodeBase64, formatUsdc } from './privatepay'
import {
  createPrivatePayBalanceClient, originalFundingSignature, privatePayBalanceMessage, privatePayFundingUrl,
  signExternalBalanceChallenge, supportsBalanceRead, type BalanceWallet,
} from './privatePayBalance'
import { signPrivatePayBalanceChallenge, type WalletRecord } from './walletVault'

const seed = new Uint8Array(32).fill(7)
let wallet: string
const signal = new AbortController().signal
const login = (payer: string, time = Date.now()) =>
  `Login to Query Filtering Service\nTimestamp: ${Math.floor(time / 1000)}\nUser: ${payer}`
const challenge = (payer: string, message = login(payer)) => ({
  wallet: payer, cluster: 'mainnet-private', challenge: message, message, expires_at: null,
  authorization_purpose: 'read_shielded_balance', requires_wallet_message_signature: true,
  payment_requires_separate_transaction_signature: true,
})
const proofFor = (payer: string) => ({ wallet: payer, cluster: 'mainnet-private' as const, message: login(payer), expiresAt: Date.now() + 60_000 })
const balance = (payer: string, units = '1234567') => ({
  wallet: payer, cluster: 'mainnet-private', mint: PRIVATEPAY_USDC, location: 'ephemeral',
  amount_base_units: units, amount_usdc: formatUsdc(units), authenticated: true,
  payment_requires_separate_transaction_signature: true, source: 'magicblock_wallet_authorized_private_balance',
})

function browserWallet() {
  const account = { address: wallet, publicKey: bs58.decode(wallet), chains: ['solana:mainnet'], features: ['solana:signMessage'] }
  const signMessage = vi.fn(async ({ message }: { message: Uint8Array }) => [{
    signedMessage: message, signature: await signAsync(message, seed),
  }])
  const provider = {
    name: 'Fixture wallet', version: '1.0.0', icon: 'data:image/svg+xml,<svg/>',
    chains: account.chains, accounts: [account], features: { 'solana:signMessage': { version: '1.0.0', signMessage } },
  }
  const connection = { id: 'test', chain: 'solana', name: provider.name, icon: provider.icon, address: wallet,
    account, wallet: provider } as BalanceWallet
  return { connection, signMessage, provider }
}

async function encryptedFixture(): Promise<WalletRecord> {
  // Published BIP39 test vector, encrypted in memory with the vault's format.
  const enc = new TextEncoder()
  const salt = new Uint8Array(16).fill(1)
  const iv = new Uint8Array(12).fill(2)
  const material = await crypto.subtle.importKey('raw', enc.encode('test only'), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310_000, hash: 'SHA-256' }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt'])
  const phrase = [...Array(11).fill('abandon'), 'about'].join(' ')
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify({ phrase })))
  return { id: 'test', format: 1, createdAt: 0, solanaAddress: history.owner, evmAddress: '',
    salt: encodeBase64(salt), iv: encodeBase64(iv), ciphertext: encodeBase64(new Uint8Array(ciphertext)) }
}

beforeAll(async () => { wallet = bs58.encode(await getPublicKeyAsync(seed)) })

describe('PrivatePAY buyer balance', () => {
  it.each(['browser', 'local'])('reads only after an exact %s message signature', async kind => {
    const local = kind === 'local' ? await encryptedFixture() : undefined
    const { connection, signMessage } = browserWallet()
    const payer = local?.solanaAddress ?? wallet
    const issued = challenge(payer)
    const units = local ? '0' : '18446744073709551615'
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(init).toMatchObject({ cache: 'no-store', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
      if (init?.method === 'GET') {
        expect(String(url)).toBe(`${PRIVATEPAY_ORIGIN}/api/privatepay/private-auth-challenge?wallet=${payer}`)
        expect(init.body).toBeUndefined()
        return Response.json(issued)
      }
      expect(init?.method).toBe('POST')
      expect(String(url)).toBe(`${PRIVATEPAY_ORIGIN}/api/privatepay/private-balance`)
      const body = JSON.parse(String(init?.body))
      expect(body).toEqual({ wallet: payer, challenge: issued.challenge, signature: expect.any(String) })
      expect(await verifyAsync(Uint8Array.from(atob(body.signature), c => c.charCodeAt(0)),
        new TextEncoder().encode(issued.challenge), bs58.decode(payer), { zip215: false })).toBe(true)
      return Response.json(balance(payer, units))
    })
    const client = createPrivatePayBalanceClient(request)
    const proof = await client.challenge(payer, signal)
    expect(signMessage).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
    await expect(client.read(payer, proof, (p, s) => local ? signPrivatePayBalanceChallenge(local, 'test only', p, s)
      : signExternalBalanceChallenge(connection, p, s), signal)).resolves.toBe(formatUsdc(units))
    expect(signMessage).toHaveBeenCalledTimes(local ? 0 : 1)
    expect(request).toHaveBeenCalledTimes(2)
    if (local) {
      await expect(signPrivatePayBalanceChallenge(local, 'incorrect', proof, signal)).rejects.toThrow(/unlock/i)
      await expect(signPrivatePayBalanceChallenge({ ...local, solanaAddress: wallet }, 'test only', proofFor(wallet), signal))
        .rejects.toThrow(/address mismatch|does not match the protected balance owner/i)
    }
  })

  it.each(['mock', 'appended instruction', 'wrong signer', 'expired', 'future time', 'wallet', 'cluster', 'detached challenge',
    'wrong purpose', 'unsigned', 'transaction flag', 'invalid expiry', 'provider expiry'])('rejects %s at challenge review', async reason => {
    let original = login(wallet)
    if (reason === 'mock') original = 'MOCK: ' + original
    if (reason === 'appended instruction') original += '\nTransfer USDC'
    if (reason === 'wrong signer') original = login(history.owner)
    if (reason === 'expired') original = login(wallet, Date.now() - 301_000)
    if (reason === 'future time') original = login(wallet, Date.now() + 32_000)
    const overrides: Record<string, Record<string, unknown>> = {
      wallet: { wallet: history.owner }, cluster: { cluster: 'mainnet' }, 'detached challenge': { challenge: 'nonce' },
      'wrong purpose': { authorization_purpose: 'pay' }, unsigned: { requires_wallet_message_signature: false },
      'transaction flag': { payment_requires_separate_transaction_signature: false },
      'invalid expiry': { expires_at: 'bad' }, 'provider expiry': { expires_at: new Date(Date.now() - 1000).toISOString() },
    }
    const request = vi.fn<typeof fetch>(async () => Response.json({ ...challenge(wallet, original), ...overrides[reason] }))
    await expect(createPrivatePayBalanceClient(request).challenge(wallet, signal)).rejects.toThrow()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each(['wrong key', 'changed message', 'disconnect', 'aborted', 'wrong chain', 'expired'])('stops before posting for %s', async reason => {
    const { connection, signMessage, provider } = browserWallet()
    const request = vi.fn<typeof fetch>()
    const controller = new AbortController()
    const proof = proofFor(wallet)
    if (reason === 'wrong chain') connection.solanaChain = 'solana:devnet'
    if (reason === 'expired') proof.expiresAt = Date.now() - 1000
    signMessage.mockImplementationOnce(async ({ message }) => {
      if (reason === 'disconnect') provider.accounts.length = 0
      if (reason === 'aborted') controller.abort()
      const signedMessage = reason === 'changed message' ? message.slice(1) : message
      return [{ signedMessage, signature: await signAsync(signedMessage, reason === 'wrong key' ? new Uint8Array(32).fill(8) : seed) }]
    })
    const client = createPrivatePayBalanceClient(request)
    await expect(client.read(wallet, proof, (p, s) => signExternalBalanceChallenge(connection, p, s), controller.signal)).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
    expect(signMessage).toHaveBeenCalledTimes(['expired', 'wrong chain'].includes(reason) ? 0 : 1)
  })

  it.each([
    { wallet: 'other' }, { mint: 'other' }, { cluster: 'devnet' }, { location: 'base' }, { authenticated: false },
    { source: 'public' }, { payment_requires_separate_transaction_signature: false }, { amount_base_units: '01' },
    { amount_base_units: '18446744073709551616' }, { amount_usdc: '2.000000' },
  ])('rejects misbound or invalid balance data %j', async change => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ ...balance(wallet), ...change }))
    await expect(createPrivatePayBalanceClient(request).read(wallet, proofFor(wallet),
      async p => signAsync(privatePayBalanceMessage(p, wallet), seed), signal)).rejects.toThrow(/did not verify/)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['PRIVATEPAY_AUTH_LOGIN_REJECTED', 403, /rejected the signed read-only login/i, undefined],
    ['PRIVATEPAY_AUTH_LOGIN_REJECTED', 403, /no transaction or payment was sent.*do not deposit again/i, 'RPC_ERROR'],
    ['PRIVATEPAY_PRIVATE_BALANCE_REJECTED', 403, /denied the protected balance read after login/i, undefined],
    ['PRIVATEPAY_PRIVATE_BALANCE_REJECTED', 422, /do not deposit again/i, undefined],
  ])('shows a safe stage-specific message for %s', async (code, status, expected, provider_error_code) => {
    const request = vi.fn<typeof fetch>(async (_url, init) => init?.method === 'GET'
      ? Response.json(challenge(wallet))
      : Response.json({ error: 'request_failed', code, ...(provider_error_code ? { provider_error_code } : {}) }, { status }))
    const client = createPrivatePayBalanceClient(request)
    const proof = await client.challenge(wallet, signal)
    await expect(client.read(wallet, proof,
      async current => signAsync(privatePayBalanceMessage(current, wallet), seed), signal)).rejects.toThrow(expected)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('offers setup without a payer and only enables reading for the selected signer', () => {
    const { connection, provider } = browserWallet()
    const owner = { accountScope: 'guest', walletId: 'external:test', payer: wallet }
    const panel = () => renderToStaticMarkup(createElement(PrivatePayBalance, { owner, externalPayer: connection }))
    const noPayer = renderToStaticMarkup(createElement(PrivatePayBalance, {}))
    expect(noPayer).toMatch(/disabled="">Read balance/)
    expect(noPayer).not.toContain('challenge')
    expect(panel()).toContain('Set up or add protected USDC')
    expect(panel()).toMatch(/>Read balance<\/button>/)
    expect(panel()).not.toContain('View exact message')
    expect(panel()).not.toContain('Login to Query Filtering Service')
    expect(privatePayFundingUrl).toBe('https://agents.pdaowallet.com/services/privatepay-x402#privatepay-shield')
    provider.accounts[0].publicKey = bs58.decode(history.owner)
    expect(supportsBalanceRead(connection)).toBe(false)
    expect(panel()).toMatch(/disabled="">Read balance/)
  })
})

describe('original PrivatePAY funding status', () => {
  const original = bs58.encode(new Uint8Array(64).fill(19))
  const pending = { signature: original, read_only: true, found: true, slot: 123, confirmation_status: 'confirmed', failed: false, finalized: false }
  it.each([
    ['unseen', { found: false, slot: null, confirmation_status: null }], ['pending', {}],
    ['finalized', { confirmation_status: 'finalized', finalized: true }], ['failed', { confirmation_status: 'finalized', failed: true }],
  ] as const)('recognizes %s from the original signature', async (expected, change) => {
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(`${PRIVATEPAY_ORIGIN}/api/privatepay/deposit-status?signature=${original}`)
      expect(init?.method).toBe('GET')
      return Response.json({ ...pending, ...change })
    })
    expect(await createPrivatePayBalanceClient(request).fundingStatus(original, signal)).toBe(expected)
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('recovers after a timeout by reading the same signature only on explicit retry', async () => {
    const request = vi.fn<typeof fetch>().mockImplementationOnce(async (_url, init) => new Promise((_, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
    })).mockResolvedValueOnce(Response.json({ ...pending, confirmation_status: 'finalized', finalized: true }))
    const client = createPrivatePayBalanceClient(request, 25)
    await expect(client.fundingStatus(original, signal)).rejects.toThrow(/timed out/)
    expect(request).toHaveBeenCalledTimes(1)
    await expect(client.fundingStatus(original, signal)).resolves.toBe('finalized')
    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual(Array(2).fill([
      `${PRIVATEPAY_ORIGIN}/api/privatepay/deposit-status?signature=${original}`, 'GET',
    ]))
  })
  it.each([{ signature: 'another' }, { read_only: false }, { finalized: true }, { found: false }, { slot: -1 }])('rejects inconsistent status %j', async change => {
    const client = createPrivatePayBalanceClient(async () => Response.json({ ...pending, ...change }))
    await expect(client.fundingStatus(original, signal)).rejects.toThrow()
    expect(() => originalFundingSignature('another')).toThrow(/original/)
  })
})
