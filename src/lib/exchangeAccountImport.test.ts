import { describe, expect, it } from 'vitest'
import {
  createImportRequestGuard, importBalanceCsv, importWatchAddress, parseBalanceCsv,
  readExchangeImports, removeExchangeImport, saveExchangeImport, snapshotDate,
} from './exchangeAccountImport'

const scope = 'auth0|synthetic-import-A'
const csv = 'asset,balance,account\nBTC,0.125,Spot\nUSDC,9007199254740993.000001,Spot'
const date = '2026-11-20'
const now = Date.parse('2026-11-21T12:00:00.000Z')
const input = { accountScope: scope, provider: 'binance' as const, label: 'Synthetic spot balances', date, now }
function statement(source = csv) {
  const parsed = parseBalanceCsv(source)
  return importBalanceCsv({ ...input, csv: parsed, columns: parsed.suggested })
}
function storage() {
  const entries = new Map<string, string>()
  return { getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value) }, entries }
}
describe('local balance import: quantities, source meaning and complete validation', () => {
  it('keeps exact quantities beyond Number precision, without adding signer or live-account authority', () => {
    const result = statement()
    expect(result).toMatchObject({ kind: 'statement', canSign: false, canTrade: false, accountScope: scope,
      holdings: [{ amount: '0.125' }, { amount: '9007199254740993.000001' }] })
    expect(JSON.stringify(result)).not.toMatch(/privateKey|accessToken|providerAccountId/)
  })
  it('imports the documented Kraken balance fields and chooses Quantity, not USD valuation', () => {
    // Fields from Kraken's Balance Exports document, not a private customer file.
    const nativeFields = 'Currency,Symbol,Wallet,Quantity,Price (USD),Total Value (USD)\r\nBitcoin,BTC,Spot,0.12345678,100000,12345.678\r\n'
    const parsed = parseBalanceCsv(nativeFields)
    expect(parsed.suggested).toEqual({ asset: 1, amount: 3, account: 2 })
    const result = importBalanceCsv({ ...input, provider: 'kraken', csv: parsed, columns: parsed.suggested })
    expect(result).toMatchObject({ kind: 'statement', holdings: [{ asset: 'BTC', amount: '0.12345678', account: 'Spot' }] })
    const combined = parseBalanceCsv('Currency/Symbol,Wallet,Quantity,Price,Total value\nETH,Spot,2.1,50,105')
    expect(combined.suggested).toEqual({ asset: 0, account: 1, amount: 2 })
  })
  it('handles UTF-8 BOM, CRLF, quoted commas and escaped quotes without persisting unmapped fields', () => {
    const result = statement('\uFEFFasset,balance,account,note\r\nBTC,"1.000","Spot, ""main""",ignored\r\n')
    expect(result).toMatchObject({ holdings: [{ asset: 'BTC', amount: '1', account: 'Spot, "main"' }] })
    expect(JSON.stringify(result)).not.toContain('ignored')
  })
  it.each([
    'asset,balance\nBTC,-1', 'asset,balance\nBTC,1e5', 'asset,balance\nBTC,"1,234"',
    'asset,balance\nBTC,NaN', 'asset,balance\nBTC,Infinity', 'asset,balance\nBTC,00.1',
    'asset,balance\nBTC,1\nBTC,2', 'asset,balance\nBTC,1\nETH,broken',
  ])('rejects the entire snapshot, not just bad rows: %s', source => {
    expect(() => statement(source)).toThrow()
  })
  it.each([
    'asset,balance,api.key\nBTC,1,no', 'asset,balance,secret\nBTC,1,no',
    'asset,amount,Transaction Type\nBTC,1,Buy', 'asset,balance,txid\nBTC,1,x',
    'asset,balance,note\nBTC,1,=HYPERLINK("bad")', 'asset,balance,note\nBTC,1,@bad',
    'asset,balance\nBTC,1,extra', 'asset,balance\nBTC,"1', 'asset,asset\nBTC,1',
  ])('rejects credential/history/formula/malformed files: %s', source => {
    expect(() => parseBalanceCsv(source)).toThrow()
  })
  it('requires deliberate non-overlapping column mapping and rejects oversized files/rows', () => {
    const parsed = parseBalanceCsv(csv)
    expect(() => importBalanceCsv({ ...input, csv: parsed, columns: { asset: 0, amount: 0, account: null } })).toThrow()
    expect(() => parseBalanceCsv('x'.repeat(256 * 1024 + 1))).toThrow()
    expect(() => parseBalanceCsv('asset,balance\n' + 'BTC,1\n'.repeat(1001))).toThrow()
  })
  it('validates real UTC dates and rejects future snapshots', () => {
    expect(snapshotDate(date, now)).toBe('2026-11-20T00:00:00.000Z')
    expect(() => snapshotDate('2026-02-30', now)).toThrow()
    expect(() => snapshotDate('2026-11-22', now)).toThrow()
  })
})
describe('public watch addresses never become connected wallets', () => {
  it('validates base58 length and EVM checksum while preserving the explicit network', () => {
    const sol = importWatchAddress({ ...input, network: 'solana-mainnet', address: '11111111111111111111111111111111' })
    expect(sol).toMatchObject({ kind: 'watch-address', network: 'solana-mainnet', canSign: false, canTrade: false })
    expect(sol).not.toHaveProperty('holdings')
    const evm = importWatchAddress({ ...input, network: 'ethereum-mainnet', address: '0x52908400098527886e0f7030069857d2e4169ee7' })
    expect(evm).toHaveProperty('address', '0x52908400098527886E0F7030069857D2E4169EE7')
    expect(() => importWatchAddress({ ...input, network: 'solana-mainnet', address: 'not an address' })).toThrow()
    expect(() => importWatchAddress({ ...input, network: 'ethereum-mainnet', address: '0x52908400098527886E0F7030069857D2E4169Ee7' })).toThrow()
  })
})
describe('workspace isolation, refresh and async cancellation', () => {
  it('persists only in the selected workspace, replaces the same portfolio snapshot, and removes only that record', () => {
    const local = storage(), first = statement()
    saveExchangeImport(local, scope, first)
    expect(readExchangeImports(local, 'auth0|B')).toEqual([])
    const replacement = statement('asset,balance,account\nBTC,2,Spot')
    const updated = saveExchangeImport(local, scope, replacement)
    expect(updated).toHaveLength(1)
    expect(updated[0].id).toBe(first.id)
    expect(updated[0]).toHaveProperty('holdings', [{ asset: 'BTC', amount: '2', account: 'Spot' }])
    expect(() => saveExchangeImport(local, 'auth0|B', first)).toThrow()
    expect(removeExchangeImport(local, scope, first.id)).toEqual([])
  })
  it('rejects tampered capability/owner data and preserves corrupt older storage instead of overwriting it', () => {
    const local = storage(), record = statement()
    saveExchangeImport(local, scope, record)
    expect(() => saveExchangeImport(local, scope, { ...record, canSign: true } as never)).toThrow()
    const key = [...local.entries.keys()][0]
    local.entries.set(key, '{broken')
    expect(() => saveExchangeImport(local, scope, statement())).toThrow()
    expect(local.entries.get(key)).toBe('{broken')
  })
  it('invalidates stale file/provider results on cancel, replacement or account switch', () => {
    const guard = createImportRequestGuard()
    const first = guard.begin(scope)
    first.assertCurrent(scope)
    expect(() => first.assertCurrent('auth0|B')).toThrow()
    const second = guard.begin(scope)
    expect(first.signal.aborted).toBe(true)
    expect(() => first.assertCurrent(scope)).toThrow()
    second.assertCurrent(scope)
    guard.cancel()
    expect(() => second.assertCurrent(scope)).toThrow()
  })
})
