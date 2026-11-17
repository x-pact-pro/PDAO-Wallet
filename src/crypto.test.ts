import { describe, expect, it } from 'vitest'
import { base58Encode, createEncryptedWallet, deriveAccountSet, deriveAddresses, exportBundle, parseBundle, unlockWallet } from './crypto'

describe('encrypted wallet vault', () => {
  it('preserves addresses after encrypt and decrypt', async () => {
    const created = await createEncryptedWallet({ label: 'Test', mode: 'independent', secret: 'a-correct-horse-secret' })
    const clear = await unlockWallet(created.record, 'a-correct-horse-secret')
    expect(deriveAddresses(clear.mnemonic).ethereumAddress).toBe(created.record.ethereumAddress)
  }, 20_000)
  it('rejects wrong recovery secret', async () => {
    const created = await createEncryptedWallet({ label: 'Test', mode: 'independent', secret: 'a-correct-horse-secret' })
    await expect(unlockWallet(created.record, 'the-wrong-secret')).rejects.toThrow()
  }, 20_000)
  it('round trips encrypted export', async () => {
    const created = await createEncryptedWallet({ label: 'Test', mode: 'independent', secret: 'a-correct-horse-secret' })
    expect(parseBundle(exportBundle(created.record)).ethereumAddress).toBe(created.record.ethereumAddress)
  }, 20_000)
  it('rejects an empty recovery secret on every legacy unlock path', async () => {
    const created = await createEncryptedWallet({ label: 'Test', mode: 'independent', secret: 'a-correct-horse-secret' })
    await expect(unlockWallet(created.record)).rejects.toThrow('original recovery secret')
  }, 20_000)
  it('rejects attacker-controlled backup fields and oversized bundles', async () => {
    const created = await createEncryptedWallet({ label: 'Test', mode: 'independent', secret: 'a-correct-horse-secret' })
    const parsed = JSON.parse(exportBundle(created.record))
    parsed.wallet.mnemonic = 'must never be accepted'
    expect(() => parseBundle(JSON.stringify(parsed))).toThrow('malformed')
    expect(() => parseBundle('x'.repeat(180001))).toThrow('size limit')
  }, 20_000)
  it('derives multiple deterministic EVM and Solana accounts', async () => {
    const created = await createEncryptedWallet({ label: 'Test', mode: 'independent', secret: 'a-correct-horse-secret' })
    const accounts = deriveAccountSet(created.mnemonic, 3)
    expect(accounts).toHaveLength(3)
    expect(new Set(accounts.map((account) => account.ethereumAddress)).size).toBe(3)
    expect(new Set(accounts.map((account) => account.solanaAddress)).size).toBe(3)
  }, 20_000)
  it('encodes Solana secret bytes as Base58', () => {
    expect(base58Encode(new Uint8Array([0, 0, 1]))).toBe('112')
  })
})
