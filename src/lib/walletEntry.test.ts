import { describe, expect, it } from 'vitest'
import { sectionFromHash } from './sections'
import { swapDisplayUnits } from './swapAmounts'
import { SOL_PDAO_ADDRESS, SOL_USDC_ADDRESS } from './tradeTokens'
import { readWalletConnectRedirectUri, readWalletEntry } from './walletEntry'

const trade = (network: string, from: string, to: string, amount: string) =>
  `#trade?network=${network}&from=${from}&to=${to}&amount=${amount}`

describe('trade fragments', () => {
  it.each([
    ['SOL', 'PDAO', SOL_PDAO_ADDRESS, 'buy'], ['PDAO', 'SOL', SOL_PDAO_ADDRESS, 'sell'],
    ['SOL', 'USDC', SOL_USDC_ADDRESS, 'buy'], ['USDC', 'SOL', SOL_USDC_ADDRESS, 'sell'],
  ])('prefills the routed Solana pair %s to %s', (from, to, mint, side) => {
    expect(readWalletEntry(trade('solana', from, to, '0.005000')))
      .toEqual({ kind: 'jupiter', mint, side, amount: '0.005000' })
  })

  it.each([['ETH', 'USDC'], ['USDC', 'ETH']])('opens the Ethereum executor for %s to %s', (from, to) => {
    expect(readWalletEntry(trade('ethereum', from, to, '1.1')))
      .toEqual({ kind: 'ethereum', direction: `${from} to ${to}`, amount: '1.1' })
  })

  it.each([
    trade('mainnet', 'SOL', 'PDAO', '1'), trade('ethereum', 'ETH', 'PDAO', '1'),
    trade('solana', 'PDAO', 'USDC', '1'), trade('solana', 'SOL', 'SOL', '1'),
    trade('solana', 'PDAO', 'SOL', '0.0000001'), trade('ethereum', 'USDC', 'ETH', '1.0000001'),
    trade('solana', 'SOL', 'USDC', '0.0000000001'), trade('ethereum', 'ETH', 'USDC', '0.0000000000000000001'),
    ...['-1', '0', '0.000', '', '01', '.1', '1.', '+1', '1e2', '%201', '1%0A', '%252E5']
      .map(amount => trade('solana', 'SOL', 'PDAO', amount)),
    '#trade?', '#trade?network=solana&from=SOL&amount=1',
    ...['&to=USDC', '&%61mount=1', '&payer=someone', '&sign=true', '&', '&execute']
      .map(extra => trade('solana', 'SOL', 'PDAO', '1') + extra),
  ])('rejects invalid terms %s', hash => {
    expect(readWalletEntry(hash)?.kind).toBe('invalid')
    expect(sectionFromHash(hash)).toBe('trade')
  })

  it.each([['solana', 'SOL', 9, 64], ['ethereum', 'ETH', 18, 255]] as const)(
    'checks the executable %s atomic-unit limit', (network, native, decimals, bits) => {
      const overflow = 1n << BigInt(bits)
      expect(readWalletEntry(trade(network, native, 'USDC', swapDisplayUnits(overflow - 1n, decimals)))?.kind)
        .toBe(network === 'solana' ? 'jupiter' : 'ethereum')
      expect(readWalletEntry(trade(network, native, 'USDC', swapDisplayUnits(overflow, decimals)))?.kind).toBe('invalid')
    })
})

describe('native send and payment fragments', () => {
  const recipient = '0x' + '1'.repeat(40)
  const link = 'https://pay.walletconnect.com/pay_test-123'
  const pairingUri = `wc:${'a'.repeat(64)}@2?relay-protocol=irn&symKey=${'b'.repeat(64)}`
  it('passes only validated terms through to their mounted sections', () => {
    expect(readWalletEntry(`#wallet?to=${recipient}&amount=0.01&network=ethereum`))
      .toEqual({ kind: 'send', draft: { network: 'ethereum', to: recipient, amount: '0.01' } })
    expect(readWalletEntry(`#payments?rail=walletconnect&link=${encodeURIComponent(link)}`))
      .toEqual({ kind: 'payment', intent: { rail: 'walletconnect', link } })
    expect(readWalletEntry('#payments?service=privatepay.x402&rail=privatepay'))
      .toEqual({ kind: 'payment', intent: { rail: 'privatepay', service: 'privatepay.x402' } })
  })
  it('opens the wallet with a validated WalletConnect pairing URI', () => {
    expect(readWalletEntry(`#wallet?wc_uri=${encodeURIComponent(pairingUri)}`))
      .toEqual({ kind: 'walletconnect-pairing', uri: pairingUri })
  })
  it.each([
    '#payments?rail=privatepay&service=unknown', '#payments?rail=privatepay&service=privatepay.x402&rail=privatepay',
    '#payments?rail=walletconnect&link=' + encodeURIComponent(link + '?amount=2'),
    '#payments?rail=walletconnect&link=' + encodeURIComponent('https://pay.walletconnect.com.example/pay_x'),
    `#wallet?network=ethereum&to=${recipient}&amount=1&to=${recipient}`, '#wallet?to=invalid',
    '#wallet?wc_uri=' + encodeURIComponent('https://evil.example/wc'),
    '#wallet?wc_uri=' + encodeURIComponent(pairingUri) + '&to=0x' + '1'.repeat(40),
  ])('does not open any action for %s', hash => {
    expect(readWalletEntry(hash)?.kind).toBe('invalid')
    expect(sectionFromHash(hash)).toBe(hash.split('?')[0].slice(1))
  })
  it.each([
    ['ethereum', '0x0000000000000000000000000000000000000000'],
    ['solana', '11111111111111111111111111111111'],
  ])('rejects a native %s handoff to the all-zero address', (network, to) => {
    const hash = `#wallet?network=${network}&to=${to}&amount=0.01`
    expect(readWalletEntry(hash)?.kind).toBe('invalid')
    expect(sectionFromHash(hash)).toBe('wallet')
  })
  it('preserves ordinary navigation and bare aliases', () => {
    for (const hash of ['#trade', '#wallet', '#payments', '#privatepay', '#markets']) expect(readWalletEntry(hash)).toBeUndefined()
    expect(sectionFromHash('#privatepay')).toBe('payments')
  })
  it.each(['#help', '#help?support', '#help?privacy', '#help?terms'])('routes the in-app resource link %s without an action intent', hash => {
    expect(readWalletEntry(hash)).toBeUndefined()
    expect(sectionFromHash(hash)).toBe('help')
  })
})

describe('WalletConnect web-wallet redirects', () => {
  const uri = `wc:${'a'.repeat(64)}@2?relay-protocol=irn&symKey=${'b'.repeat(64)}`
  it('accepts only a single valid pairing URI on the callback path', () => {
    expect(readWalletConnectRedirectUri('/wc', `?uri=${encodeURIComponent(uri)}`)).toBe(uri)
    expect(readWalletConnectRedirectUri('/', `?uri=${encodeURIComponent(uri)}`)).toBeUndefined()
  })

  it.each([
    ['/wc', ''],
    ['/wc', `?uri=${encodeURIComponent(uri)}&redirect=https://evil.example`],
    ['/wc', `?uri=${encodeURIComponent('https://evil.example/')}`],
    ['/wc', `?uri=${encodeURIComponent(`wc:${'a'.repeat(64)}@2?${'x'.repeat(1_000)}`)}`],
  ])('rejects malformed or oversized callback parameters', (path, search) => {
    expect(() => readWalletConnectRedirectUri(path, search)).toThrow()
  })
})
