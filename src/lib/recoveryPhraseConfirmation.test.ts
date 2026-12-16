import { describe, expect, it } from 'vitest'
import { createRecoveryPhraseConfirmationPositions, isRecoveryPhraseBackupConfirmed, verifyRecoveryPhraseConfirmation } from './recoveryPhraseConfirmation'

const fixturePhrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('recovery phrase confirmation', () => {
  it('chooses three distinct word positions within the phrase', () => {
    const positions = createRecoveryPhraseConfirmationPositions(12)

    expect(positions).toHaveLength(3)
    expect(new Set(positions).size).toBe(3)
    expect(positions.every(position => position >= 0 && position < 12)).toBe(true)
  })

  it('accepts all requested words after whitespace and case normalization', () => {
    expect(verifyRecoveryPhraseConfirmation(fixturePhrase, [0, 6, 11], [' ABANDON ', 'abandon', 'about'])).toBe(true)
    expect(verifyRecoveryPhraseConfirmation('cafe\u0301 alpha beta', [0, 1, 2], ['café', 'alpha', 'beta'])).toBe(true)
  })

  it('rejects an incorrect word, missing answer, duplicate position, or out-of-range position', () => {
    expect(verifyRecoveryPhraseConfirmation(fixturePhrase, [0, 6, 11], ['abandon', 'wrong', 'about'])).toBe(false)
    expect(verifyRecoveryPhraseConfirmation(fixturePhrase, [0, 6, 11], ['abandon', '', 'about'])).toBe(false)
    expect(verifyRecoveryPhraseConfirmation(fixturePhrase, [0, 0, 11], ['abandon', 'abandon', 'about'])).toBe(false)
    expect(verifyRecoveryPhraseConfirmation(fixturePhrase, [0, 6, 12], ['abandon', 'abandon', 'about'])).toBe(false)
  })

  it('rejects malformed challenge shapes and invalid phrase lengths', () => {
    expect(verifyRecoveryPhraseConfirmation(fixturePhrase, [0, 11], ['abandon', 'about'])).toBe(false)
    expect(verifyRecoveryPhraseConfirmation(fixturePhrase, [0, 6, 11], ['abandon', 'about'])).toBe(false)
    expect(verifyRecoveryPhraseConfirmation(fixturePhrase, [0, 6, 11], ['abandon', undefined as unknown as string, 'about'])).toBe(false)
    expect(() => createRecoveryPhraseConfirmationPositions(2)).toThrow('at least 3 words')
  })

  it('requires the phrase to be hidden for the challenge and confirms an optional BIP39 passphrase', () => {
    const check = {
      challengeStarted: true,
      phrase: fixturePhrase,
      positions: [0, 6, 11],
      answers: ['abandon', 'abandon', 'about'],
      bip39Passphrase: 'private phrase',
      bip39PassphraseConfirmation: 'private phrase',
    }

    expect(isRecoveryPhraseBackupConfirmed({ ...check, challengeStarted: false })).toBe(false)
    expect(isRecoveryPhraseBackupConfirmed(check)).toBe(true)
    expect(isRecoveryPhraseBackupConfirmed({ ...check, bip39PassphraseConfirmation: 'different' })).toBe(false)
    expect(isRecoveryPhraseBackupConfirmed({ ...check, answers: ['abandon', 'wrong', 'about'] })).toBe(false)
  })
})
