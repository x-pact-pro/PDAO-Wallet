import { describe, expect, it } from 'vitest'
import { HDNodeWallet } from 'ethers'
import { mnemonicToSeed } from '@scure/bip39'
import {
  checkRecoveryPhrase,
  createRecoveryPhrase,
  getRecoveryPhraseLanguage,
  RECOVERY_PHRASE_LANGUAGES,
  toEthersMnemonic,
} from './mnemonic'

describe('BIP39 recovery phrases', () => {
  it.each(RECOVERY_PHRASE_LANGUAGES)('generates, validates, and derives $label phrases', async ({ id }) => {
    const phrase = createRecoveryPhrase(12, id)
    expect(phrase.normalize('NFKD').trim().split(/\s+/u)).toHaveLength(12)
    expect(getRecoveryPhraseLanguage(phrase)).toBe(id)
    expect(checkRecoveryPhrase(phrase)).toBe(true)
    const seed = await mnemonicToSeed(phrase)
    expect(toEthersMnemonic(phrase).computeSeed()).toBe(`0x${Array.from(seed, byte => byte.toString(16).padStart(2, '0')).join('')}`)
    seed.fill(0)
  })

  it.each([12, 15, 18, 21, 24] as const)('accepts the BIP39 %i-word lengths', wordCount => {
    const phrase = createRecoveryPhrase(wordCount, 'english')
    expect(phrase.trim().split(/\s+/u)).toHaveLength(wordCount)
    expect(checkRecoveryPhrase(phrase)).toBe(true)
  })

  it('rejects an invalid checksum and detects unsupported phrases', () => {
    expect(checkRecoveryPhrase('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon')).toBe(false)
    expect(getRecoveryPhraseLanguage('not a wallet phrase')).toBeNull()
  })

  it('keeps the existing English EVM derivation and supports a BIP39 passphrase', async () => {
    const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    const wallet = HDNodeWallet.fromMnemonic(toEthersMnemonic(phrase), "m/44'/60'/0'/0/0")
    expect(wallet.address).toBe('0x9858EfFD232B4033E47d90003D41EC34EcaEda94')

    const plainSeed = await mnemonicToSeed(phrase)
    const protectedSeed = await mnemonicToSeed(phrase, 'private phrase')
    expect(Array.from(plainSeed)).not.toEqual(Array.from(protectedSeed))
    expect(HDNodeWallet.fromMnemonic(toEthersMnemonic(phrase, 'private phrase'), "m/44'/60'/0'/0/0").address)
      .not.toBe(wallet.address)
    plainSeed.fill(0)
    protectedSeed.fill(0)
  })
})
