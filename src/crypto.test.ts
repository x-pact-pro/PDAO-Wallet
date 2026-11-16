import { describe, expect, it } from 'vitest'
import { createEncryptedWallet, deriveAddresses, parseBundle, exportBundle, unlockWallet } from './crypto'

describe('encrypted wallet vault', () => {
  it('preserves addresses after encrypt and decrypt', async () => {
    const created = await createEncryptedWallet({ label: 'Test', mode: 'independent', secret: 'a-correct-horse-secret' })
    const clear = await unlockWallet(created.record, 'a-correct-horse-secret')
    expect(deriveAddresses(clear.mnemonic).ethereumAddress).toBe(created.record.ethereumAddress)
  })
  it('rejects wrong recovery secret', async () => {
    const created = await createEncryptedWallet({ label: 'Test', mode: 'independent', secret: 'a-correct-horse-secret' })
    await expect(unlockWallet(created.record, 'the-wrong-secret')).rejects.toThrow()
  })
  it('round trips encrypted export', async () => {
    const created = await createEncryptedWallet({ label: 'Test', mode: 'independent', secret: 'a-correct-horse-secret' })
    expect(parseBundle(exportBundle(created.record)).ethereumAddress).toBe(created.record.ethereumAddress)
  })
})
