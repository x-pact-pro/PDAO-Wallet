const REQUIRED_WORDS = 3

export type RecoveryPhraseBackupCheck = {
  challengeStarted: boolean
  phrase: string
  positions: number[]
  answers: string[]
  bip39Passphrase: string
  bip39PassphraseConfirmation: string
}

export function createRecoveryPhraseConfirmationPositions(wordCount: number): number[] {
  if (!Number.isInteger(wordCount) || wordCount < REQUIRED_WORDS) {
    throw new Error(`A recovery phrase must contain at least ${REQUIRED_WORDS} words.`)
  }

  const positions = new Set<number>()
  while (positions.size < REQUIRED_WORDS) {
    const value = new Uint32Array(1)
    globalThis.crypto.getRandomValues(value)
    positions.add(value[0] % wordCount)
  }
  return [...positions].sort((left, right) => left - right)
}

export function verifyRecoveryPhraseConfirmation(phrase: string, positions: number[], answers: string[]): boolean {
  const words = phrase.normalize('NFKD').trim().toLowerCase().split(/\s+/u).filter(Boolean)
  if (positions.length !== REQUIRED_WORDS || answers.length !== REQUIRED_WORDS || words.length < REQUIRED_WORDS) return false
  if (new Set(positions).size !== REQUIRED_WORDS) return false

  return positions.every((position, index) => {
    const answer = answers[index]
    return Number.isInteger(position) && position >= 0 && position < words.length && typeof answer === 'string' &&
      words[position] === answer.normalize('NFKD').trim().toLowerCase()
  })
}

export function isRecoveryPhraseBackupConfirmed({ challengeStarted, phrase, positions, answers,
  bip39Passphrase, bip39PassphraseConfirmation }: RecoveryPhraseBackupCheck): boolean {
  return challengeStarted && (!bip39Passphrase || bip39Passphrase === bip39PassphraseConfirmation) &&
    verifyRecoveryPhraseConfirmation(phrase, positions, answers)
}
