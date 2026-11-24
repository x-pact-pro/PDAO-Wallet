import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ed25519 } from '@noble/curves/ed25519'
import { SolanaSignMessage } from '@solana/wallet-standard-features'
import bs58 from 'bs58'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectedExternalWallet } from './externalWallets'
import vector from './__fixtures__/spr-bot-mandate-v1.json'
import { approveLocalMandate, mandateScope, ownerSigner, readApprovedMandate, readSignedRevocation,
  readSourceMandate, requirePrivacyMode, revokeLocalMandate, verifyMandateExport, verifyRevocationExport,
  type LocalMandate, type PrivacyMode } from './localMandate'
import { sprSigningBytes } from './spr-bot-wire.mjs'

const mandate = vector.envelope.mandate as LocalMandate
const source = { mandate, sourceSignature: vector.envelope.sourceSignature }
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const bytes = (sig: string) => Uint8Array.from(Buffer.from(sig, 'base64'))
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const decoded = new TextDecoder()

type SignInput = { message: Uint8Array }
function testSigner(address = mandate.owner, respond: (message: Uint8Array) => Uint8Array = (message) => bytes(
  decoded.decode(message).split('\n')[1] === 'revoke' ? vector.revocation.ownerSignature : vector.envelope.ownerSignature)) {
  const account = { address, publicKey: bs58.decode(address), chains: ['solana:mainnet'], features: [SolanaSignMessage] }
  const signMessage = vi.fn(async ({ message }: SignInput) => [{ signedMessage: message, signature: respond(message) }])
  const wallet = { accounts: [account], chains: ['solana:mainnet'], features: { [SolanaSignMessage]: { signMessage } } }
  const connection = { id: 'test-provider', name: 'Fixture', address, chain: 'solana', wallet, account } as unknown as ConnectedExternalWallet
  return { connection, wallet, account, signMessage }
}
function context(signer = testSigner(), selected: PrivacyMode = 'mixed') {
  const controller = new AbortController()
  const snapshot = { wallets: [signer.connection], mode: selected }
  const binding = { wallets: () => snapshot.wallets, mode: () => snapshot.mode, signal: controller.signal }
  return { signer, snapshot, controller, binding }
}

function synthetic(action: 'trade' | 'private_transfer' | 'unshield', venue?: 'jupiter' | 'pump') {
  const owner = ed25519.utils.randomPrivateKey(), dedicated = ed25519.utils.randomPrivateKey()
  const publicAddress = (key: Uint8Array) => bs58.encode(ed25519.getPublicKey(key))
  const common = { ...mandate, owner: publicAddress(owner), sourceAccount: publicAddress(dedicated), privacy: 'mixed' as const }
  const terms: LocalMandate = action === 'trade' ? { ...common, action, venue: venue ?? 'jupiter', beneficiary: common.sourceAccount,
    minRateNumerator: '3', minRateDenominator: '7' } : { ...common, action, venue: 'default-ring' }
  const partial = { mandate: terms, sourceSignature: b64(ed25519.sign(sprSigningBytes('source-binding', terms), dedicated)) }
  const signer = testSigner(terms.owner, m => ed25519.sign(m, owner))
  return { terms, partial, signer }
}

beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(vector.asOf) })
afterEach(() => vi.restoreAllMocks())

describe('offline owner review', () => {
  it('uses the exact published bytes, digest and approved export; signs only on explicit approval', async () => {
    const { signer, binding } = context()
    const request = readSourceMandate(JSON.stringify(source), 'private_only')
    expect(signer.signMessage).not.toHaveBeenCalled()
    expect(hash(sprSigningBytes('source-binding', request.mandate))).toBe(vector.sourceBytesSha256)
    expect(hash(sprSigningBytes('mandate', request.mandate))).toBe(vector.mandateBytesSha256)
    expect(mandateScope(request.mandate)).toEqual(vector.scope)
    const signed = await approveLocalMandate(request, binding)
    expect(signer.signMessage).toHaveBeenCalledExactlyOnceWith({ account: signer.account, message: sprSigningBytes('mandate', mandate) })
    expect(JSON.parse(verifyMandateExport(signed, 'private_only'))).toEqual(vector.envelope)
  })

  it.each(['jupiter', 'pump'] as const)('admits a source-bound public %s trade at its exact rate in public and mixed only', async venue => {
    const { terms, partial, signer } = synthetic('trade', venue)
    const file = JSON.stringify(partial)
    expect(readSourceMandate(file, 'mixed').mandate).toEqual(terms)
    expect(() => readSourceMandate(file, 'private_only')).toThrow('Private only')
    const signed = await approveLocalMandate(readSourceMandate(file, 'public_only'), context(signer, 'public_only').binding)
    expect(JSON.parse(verifyMandateExport(signed, 'public_only')).mandate.beneficiary).toBe(terms.sourceAccount)
    expect(() => verifyMandateExport(signed, 'private_only')).toThrow('Private only')
  })

  it.each(['private_transfer', 'unshield'] as const)('requires mixed mode for %s with signed mixed privacy', async action => {
    const { partial, signer } = synthetic(action)
    const text = JSON.stringify(partial)
    for (const mode of ['public_only', 'private_only'] as const) expect(() => readSourceMandate(text, mode)).toThrow(/only/)
    const request = readSourceMandate(text, 'mixed')
    expect((await approveLocalMandate(request, context(signer).binding)).mandate.action).toBe(action)
  })

  it('checks the selected mode before opening the signer and rejects unknown mode', async () => {
    const { binding, signer } = context(testSigner(), 'public_only')
    await expect(approveLocalMandate(source, binding)).rejects.toThrow('Public only')
    expect(signer.signMessage).not.toHaveBeenCalled()
    expect(() => requirePrivacyMode(mandate, '' as PrivacyMode)).toThrow('Select')
  })

  it('rejects additional, repeated, rounded, ambiguous and oversized fields', () => {
    const text = JSON.stringify(source)
    for (const changed of [text.replace('"maxOrders":4', '"maxOrders":4,"maxOrders":4'),
      text.replace('"maxOrders":4', '"maxOrders":3.99999999999999999'), text.replace('"maxOrders":4', '"maxOrders":4e0'),
      JSON.stringify({ ...source, secrets: 'unexpected' }), JSON.stringify({ ...source, mandate: { ...mandate, extra: true } }),
      text.padEnd(17_000), '{}', JSON.stringify(vector.envelope)]) {
      expect(() => readSourceMandate(changed, 'mixed')).toThrow()
    }
  })

  it('rejects unsupported actions, false private trades or unshielding, replaced beneficiaries and unbound terms', () => {
    const { partial } = synthetic('trade')
    for (const changes of [{ action: 'arbitrary' }, { beneficiary: mandate.owner }, { beneficiary: undefined },
      { minRateDenominator: '0' }, { privacy: 'private_only' }, { maxTotalFee: '301' }]) {
      expect(() => readSourceMandate(JSON.stringify({ ...partial, mandate: { ...partial.mandate, ...changes } }), 'mixed')).toThrow()
    }
    expect(() => readSourceMandate(JSON.stringify({ ...source, mandate: { ...mandate, action: 'unshield' } }), 'mixed')).toThrow()
    expect(() => readSourceMandate(JSON.stringify({ ...source, sourceSignature: vector.envelope.ownerSignature }), 'mixed')).toThrow('Dedicated source')
  })

  it('checks public key, chain, capability and live wallet membership', () => {
    const { account, wallet, connection } = testSigner()
    expect(ownerSigner([connection], mandate.owner)).toBe(connection)
    for (const changed of [{ publicKey: bs58.decode(mandate.agent) }, { features: [] }, { chains: ['solana:devnet'] }]) {
      wallet.accounts = [{ ...account, ...changed }]
      expect(ownerSigner([connection], mandate.owner)).toBeUndefined()
    }
    wallet.accounts = []
    expect(ownerSigner([connection], mandate.owner)).toBeUndefined()
  })

  it.each(['cancel', 'disconnect', 'replace signer', 'change mode', 'expire'] as const)('discards the pending owner approval on %s', async change => {
    const { signer, snapshot, controller, binding } = context()
    const promise = approveLocalMandate(source, binding)
    expect(signer.signMessage).toHaveBeenCalledTimes(1)
    if (change === 'cancel') controller.abort()
    if (change === 'disconnect') signer.wallet.accounts = []
    if (change === 'replace signer') snapshot.wallets = [testSigner().connection]
    if (change === 'change mode') snapshot.mode = 'private_only'
    if (change === 'expire') vi.mocked(Date.now).mockReturnValue(mandate.expiresAt)
    await expect(promise).rejects.toThrow()
  })

  it('rejects a modified returned message, a wrong-domain signature and an extra result', async () => {
    const { signer, binding } = context()
    const wrong = bytes(vector.revocation.ownerSignature)
    signer.signMessage.mockResolvedValueOnce([{ signedMessage: new Uint8Array(0), signature: wrong }])
    await expect(approveLocalMandate(source, binding)).rejects.toThrow('different message')
    signer.signMessage.mockImplementationOnce(async ({ message }) => [{ signedMessage: message, signature: wrong }])
    await expect(approveLocalMandate(source, binding)).rejects.toThrow('Owner approval')
    signer.signMessage.mockImplementationOnce(async ({ message }) => Array(2).fill({ signedMessage: message, signature: wrong }))
    await expect(approveLocalMandate(source, binding)).rejects.toThrow('different message')
  })

  it('allows future start, rejects expiry at its exact boundary for new approvals and downloads', async () => {
    vi.mocked(Date.now).mockReturnValue(mandate.validFrom - 1)
    const request = readSourceMandate(JSON.stringify(source), 'mixed')
    const signed = await approveLocalMandate(request, context().binding)
    vi.mocked(Date.now).mockReturnValue(mandate.expiresAt)
    expect(() => readSourceMandate(JSON.stringify(source), 'mixed')).toThrow('expired')
    expect(() => verifyMandateExport(signed, 'mixed')).toThrow('expired')
  })
})

describe('local revocation', () => {
  it('verifies a prior approval, bypasses the spending filter/expiry and signs the exact four-field scope', async () => {
    vi.mocked(Date.now).mockReturnValue(mandate.expiresAt + 1)
    const { binding, signer } = context(testSigner(), 'public_only')
    const prior = readApprovedMandate(JSON.stringify(vector.envelope))
    expect(signer.signMessage).not.toHaveBeenCalled()
    const revoke = await revokeLocalMandate(prior, binding)
    expect(signer.signMessage).toHaveBeenCalledExactlyOnceWith({ account: signer.account, message: sprSigningBytes('revoke', vector.scope) })
    expect(JSON.parse(verifyRevocationExport(prior, revoke))).toEqual(vector.revocation)
    expect(readSignedRevocation(JSON.stringify(vector.revocation), prior)).toEqual(revoke)
    expect(signer.signMessage).toHaveBeenCalledTimes(1)
  })

  it('requires a valid source and prior owner signature and rejects unbound revocations', () => {
    for (const file of [source, { ...vector.envelope, ownerSignature: source.sourceSignature },
      { ...vector.envelope, sourceSignature: vector.envelope.ownerSignature }]) expect(() => readApprovedMandate(JSON.stringify(file))).toThrow()
    const prior = readApprovedMandate(JSON.stringify(vector.envelope))
    for (const scope of [{ owner: mandate.agent }, { agent: mandate.owner }, { mandateId: 'other' }, { mandateDigest: '0'.repeat(64) }]) {
      expect(() => readSignedRevocation(JSON.stringify({ ...vector.revocation, scope: { ...vector.scope, ...scope } }), prior)).toThrow()
    }
    expect(() => readSignedRevocation(JSON.stringify({ ...vector.revocation, ownerSignature: vector.envelope.ownerSignature }), prior)).toThrow()
  })

  it('rejects an authentic revocation from the same owner for a different mandate digest', async () => {
    const { partial, signer } = synthetic('trade')
    const prior = await approveLocalMandate(partial, context(signer).binding)
    const scope = { ...mandateScope(prior.mandate), mandateDigest: '0'.repeat(64) }
    const message = sprSigningBytes('revoke', scope)
    const [signed] = await signer.signMessage({ message })
    const text = JSON.stringify({ scope, ownerSignature: b64(signed.signature) })
    expect(() => readSignedRevocation(text, prior)).toThrow('different mandate')
  })

  it('discards a stale revoke response', async () => {
    const prior = readApprovedMandate(JSON.stringify(vector.envelope))
    const { binding, snapshot } = context()
    const response = revokeLocalMandate(prior, binding)
    snapshot.mode = 'public_only'
    await expect(response).rejects.toThrow('changed')
  })
})

// Integration job supplies the independently checked-out executor. Wallet bundles never import Node or SQLite.
const executorPath = process.env.PDAO_SPR_EXECUTOR_MODULE
it.runIf(executorPath)('installs and revokes wallet exports in the same real offline Exchange ledger across restart', async () => {
  const { openSprBotExecutor } = createRequire(import.meta.url)(executorPath!)
  const dir = mkdtempSync(join(tmpdir(), 'wallet-mandate-'))
  const options = { filename: join(dir, 'ledger.sqlite'), clock: () => vector.asOf }
  let executor = openSprBotExecutor(options)
  try {
    const signed = await approveLocalMandate(source, context().binding)
    const installed = executor.install(JSON.parse(verifyMandateExport(signed, 'mixed')))
    expect(installed).toMatchObject({ state: 'active', executable: false, scope: vector.scope })
    expect(executor.reserve(vector.operation).state).toBe('reserved')
    const prior = readApprovedMandate(JSON.stringify(signed))
    const revoked = JSON.parse(verifyRevocationExport(prior, await revokeLocalMandate(prior, context().binding)))
    expect(executor.status(vector.scope).state).toBe('active') // downloading alone has no effect
    expect(executor.revoke(revoked)).toMatchObject({ state: 'revoked', replay: false })
    executor.close(); executor = openSprBotExecutor(options)
    expect(executor.revoke(revoked)).toMatchObject({ state: 'revoked', replay: true })
    expect(executor.claim(vector.operation)).toMatchObject({ state: 'revoked', firstHandoff: false })
    expect(executor.install(signed).state).toBe('revoked')
    for (const action of ['trade', 'unshield'] as const) {
      const { partial, signer } = synthetic(action)
      const approved = await approveLocalMandate(readSourceMandate(JSON.stringify(partial), 'mixed'), context(signer).binding)
      expect(executor.install(approved)).toMatchObject({ state: 'active', scope: mandateScope(approved.mandate) })
      expect(executor.revoke(await revokeLocalMandate(approved, context(signer, 'private_only').binding)).state).toBe('revoked')
    }
  } finally { executor.close(); rmSync(dir, { recursive: true, force: true }) }
}, 90_000)
