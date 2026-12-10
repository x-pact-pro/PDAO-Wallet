import { generateMnemonic, validateMnemonic } from '@scure/bip39'
import { wordlist as czech } from '@scure/bip39/wordlists/czech.js'
import { wordlist as english } from '@scure/bip39/wordlists/english.js'
import { wordlist as french } from '@scure/bip39/wordlists/french.js'
import { wordlist as italian } from '@scure/bip39/wordlists/italian.js'
import { wordlist as japanese } from '@scure/bip39/wordlists/japanese.js'
import { wordlist as korean } from '@scure/bip39/wordlists/korean.js'
import { wordlist as portuguese } from '@scure/bip39/wordlists/portuguese.js'
import { wordlist as simplifiedChinese } from '@scure/bip39/wordlists/simplified-chinese.js'
import { wordlist as spanish } from '@scure/bip39/wordlists/spanish.js'
import { wordlist as traditionalChinese } from '@scure/bip39/wordlists/traditional-chinese.js'
import { Mnemonic, Wordlist } from 'ethers'

export const RECOVERY_PHRASE_LANGUAGES = [
  { id: 'english', label: 'English', locale: 'en', words: english },
  { id: 'spanish', label: 'Español', locale: 'es', words: spanish },
  { id: 'french', label: 'Français', locale: 'fr', words: french },
  { id: 'italian', label: 'Italiano', locale: 'it', words: italian },
  { id: 'portuguese', label: 'Português', locale: 'pt', words: portuguese },
  { id: 'czech', label: 'Čeština', locale: 'cs', words: czech },
  { id: 'japanese', label: '日本語', locale: 'ja', words: japanese },
  { id: 'korean', label: '한국어', locale: 'ko', words: korean },
  { id: 'simplified-chinese', label: '简体中文', locale: 'zh_cn', words: simplifiedChinese },
  { id: 'traditional-chinese', label: '繁體中文', locale: 'zh_tw', words: traditionalChinese },
] as const

export type RecoveryPhraseLanguage = typeof RECOVERY_PHRASE_LANGUAGES[number]['id']
export type RecoveryPhraseWordCount = 12 | 15 | 18 | 21 | 24

const strengthForWordCount: Record<RecoveryPhraseWordCount, number> = {
  12: 128, 15: 160, 18: 192, 21: 224, 24: 256,
}

const wordIndexes = new Map<RecoveryPhraseLanguage, Map<string, number>>(
  RECOVERY_PHRASE_LANGUAGES.map(({ id, words }) => [
    id,
    new Map(words.map((word, index) => [word.normalize('NFKD').toLowerCase(), index])),
  ]),
)

class ScureWordlist extends Wordlist {
  private readonly indexes: Map<string, number>
  private readonly language: typeof RECOVERY_PHRASE_LANGUAGES[number]

  constructor(language: typeof RECOVERY_PHRASE_LANGUAGES[number]) {
    super(language.locale)
    this.language = language
    this.indexes = wordIndexes.get(language.id)!
  }

  getWord(index: number): string {
    const word = this.language.words[index]
    if (!word) throw new Error('Invalid recovery phrase word index.')
    return word
  }

  getWordIndex(word: string): number {
    return this.indexes.get(word.normalize('NFKD').toLowerCase()) ?? -1
  }

  split(phrase: string): string[] {
    return phrase.normalize('NFKD').toLowerCase().trim().split(/\s+/u).filter(Boolean)
  }

  join(words: string[]): string {
    return words.join(this.language.id === 'japanese' ? '\u3000' : ' ')
  }
}

function languageEntry(language: RecoveryPhraseLanguage) {
  const entry = RECOVERY_PHRASE_LANGUAGES.find(item => item.id === language)
  if (!entry) throw new Error('Choose a supported BIP39 recovery phrase language.')
  return entry
}

export function createRecoveryPhrase(wordCount: RecoveryPhraseWordCount = 12, language: RecoveryPhraseLanguage = 'english'): string {
  const entry = languageEntry(language)
  return generateMnemonic(entry.words, strengthForWordCount[wordCount])
}

export function getRecoveryPhraseLanguage(phrase: string): RecoveryPhraseLanguage | null {
  const normalized = phrase.trim().normalize('NFKD').toLowerCase()
  const words = normalized.split(/\s+/u).filter(Boolean)
  if (![12, 15, 18, 21, 24].includes(words.length)) return null
  for (const { id, words: list } of RECOVERY_PHRASE_LANGUAGES) {
    const indexes = wordIndexes.get(id)!
    if (words.every(word => indexes.has(word)) && validateMnemonic(normalized, list)) return id
  }
  return null
}

export function checkRecoveryPhrase(phrase: string): boolean {
  return getRecoveryPhraseLanguage(phrase) !== null
}

export function toEthersMnemonic(phrase: string, passphrase = ''): Mnemonic {
  const language = getRecoveryPhraseLanguage(phrase)
  if (!language) throw new Error('That BIP39 recovery phrase is invalid. Check its words, order, and checksum.')
  const entry = languageEntry(language)
  return Mnemonic.fromPhrase(phrase.normalize('NFKD'), passphrase.normalize('NFKD'), new ScureWordlist(entry))
}
