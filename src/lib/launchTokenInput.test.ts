import { describe, expect, it, vi } from 'vitest'
import bs58 from 'bs58'
import { parseLaunchTokenInput } from './launchTokenInput'

const mint = bs58.encode(Uint8Array.from({ length: 32 }, (_, i) => i + 1))
const other = bs58.encode(Uint8Array.from({ length: 32 }, (_, i) => i + 2))

describe('launch token identity import', () => {
  it('accepts a canonical 32-byte Solana address without claiming on-chain existence', () => {
    expect(parseLaunchTokenInput(`  ${mint}\n`)).toEqual({ mint, source: 'mint' })
  })

  it.each([
    [`https://pump.fun/coin/${mint}`, 'pump'],
    [`https://pump.fun/coin/${mint}/?source=share#details`, 'pump'],
    [`https://gmgn.ai/sol/token/7rpqjHdf_${mint}`, 'gmgn'],
    [`https://gmgn.ai/sol/token/7rpqjHdf_${mint}?ref=discarded`, 'gmgn'],
    [`https://www.gmgn.cc/kline/sol/${mint}`, 'gmgn'],
    [`https://www.gmgn.cc/kline/sol/${mint}?theme=light&interval=15`, 'gmgn'],
  ])('extracts only the explicit mint from %s', (input, source) => {
    expect(parseLaunchTokenInput(input)).toEqual({ mint, source })
  })

  it('ignores tracking/query suggestions and returns no venue, fees, action or source URL', () => {
    const parsed = parseLaunchTokenInput(`https://pump.fun/coin/${mint}?mint=${other}&venue=gmgn&action=buy`)
    expect(parsed).toEqual({ mint, source: 'pump' })
    expect(Object.keys(parsed!)).toEqual(['mint', 'source'])
  })

  it.each([
    undefined, null, 42, {}, '', 'PDAO', '$PDAO', '123', '0'.repeat(44),
    bs58.encode(new Uint8Array(31)), bs58.encode(new Uint8Array(33)),
    '0x1234567890123456789012345678901234567890',
    `https://pump.fun.evil.invalid/coin/${mint}`,
    `https://evil.invalid/?url=https://pump.fun/coin/${mint}`,
    `https://pump.fun@evil.invalid/coin/${mint}`,
    `https://user:password@pump.fun/coin/${mint}`,
    `https://pump%2efun/coin/${mint}`,
    `https://pump.fun:8443/coin/${mint}`,
    `http://pump.fun/coin/${mint}`,
    `https://pump.fun\\coin\\${mint}`,
    `https://pump.fun/coin/../coin/${mint}`,
    `https://pump.fun/%2e/coin/${mint}`,
    `https://pump.fun/coin/%31${mint.slice(1)}`,
    `https://pump.fun/coin/${mint}/buy`,
    `https://pump.fun/token/PDAO?mint=${mint}`,
    `https://www.gmgn.cc/kline/eth/${mint}`,
    `https://www.gmgn.cc/kline/sol/PDAO?address=${mint}`,
    `https://gmgn.ai/sol/token/${mint}`,
    `https://gmgn.ai/sol/token/ref_other_${mint}`,
    `https://gmgn.ai/eth/token/ref_${mint}`,
    `https://gmgn.ai/sol/address/ref_${mint}`,
    `https://gmgn.ai/sol/token/123?mint=${mint}`,
    `https://moonshot.com/token/123?mint=${mint}`,
    `https://fomo.family/token/PDAO?mint=${mint}`,
    'x'.repeat(2049),
  ])('rejects unsupported, ambiguous or malformed input %#', input => {
    expect(parseLaunchTokenInput(input)).toBeNull()
  })

  it('does not fetch submitted URLs or derive identities from a token name', () => {
    const fetch = vi.fn(() => { throw new Error('No URL resolution is permitted') })
    vi.stubGlobal('fetch', fetch)
    try {
      expect(parseLaunchTokenInput(`https://pump.fun/coin/${mint}`)?.mint).toBe(mint)
      expect(parseLaunchTokenInput('https://moonshot.com/coin/PDAO')).toBeNull()
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
