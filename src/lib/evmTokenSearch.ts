import type { LifiEvmToken } from './lifiEvm'

export const EVM_NATIVE_TOKEN_ADDRESS = '0x0000000000000000000000000000000000000000'

export type EvmTokenSearchResult = Readonly<{
  matches: readonly LifiEvmToken[]
  totalMatches: number
}>

const searchLimit = 40

/**
 * Search the already-loaded LI.FI token catalog without changing its trust
 * policy. Keep LI.FI's supported unverified tokens available; only tokens
 * already marked flagged by LI.FI are omitted.
 */
export function searchEvmTokens(tokens: readonly LifiEvmToken[], query: string): EvmTokenSearchResult {
  const normalized = query.trim().toLocaleLowerCase()
  if (!normalized) return { matches: [], totalMatches: 0 }

  const eligible = tokens.filter(token =>
    token.address.toLowerCase() === EVM_NATIVE_TOKEN_ADDRESS || token.verificationStatus !== 'flagged')
  const matches = eligible.filter(token =>
    token.symbol.toLocaleLowerCase().includes(normalized) ||
    token.name.toLocaleLowerCase().includes(normalized) ||
    token.address.toLowerCase().includes(normalized))

  matches.sort((left, right) => {
    const rank = (token: LifiEvmToken) => {
      const symbol = token.symbol.toLocaleLowerCase()
      const name = token.name.toLocaleLowerCase()
      if (symbol === normalized) return 0
      if (symbol.startsWith(normalized)) return 1
      if (name.startsWith(normalized)) return 2
      if (token.address.toLowerCase() === normalized) return 3
      return 4
    }
    const verifiedFirst = Number(right.verificationStatus === 'verified') - Number(left.verificationStatus === 'verified')
    return rank(left) - rank(right) || verifiedFirst || left.symbol.localeCompare(right.symbol) ||
      left.address.localeCompare(right.address)
  })

  return { matches: matches.slice(0, searchLimit), totalMatches: matches.length }
}
