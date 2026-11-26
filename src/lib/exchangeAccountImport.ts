import bs58 from 'bs58'
import { getAddress } from 'ethers'
/* eslint-disable no-control-regex -- Reject control characters in untrusted import fields. */

export type ExchangeProvider = 'coinbase' | 'binance' | 'bitget' | 'kraken' | 'other'
export type ImportedHolding = { asset: string; amount: string; account: string }
type ImportBase = {
  version: 1
  id: string
  accountScope: string
  provider: ExchangeProvider
  label: string
  importedAt: string
  canSign: false
  canTrade: false
}
export type ImportedExchangeRecord = ImportBase & (
  | { kind: 'statement'; asOf: string; holdings: ImportedHolding[] }
  | { kind: 'authorized-account'; asOf: string; holdings: ImportedHolding[]; providerAccountId: string }
  | { kind: 'watch-address'; network: 'solana-mainnet' | 'ethereum-mainnet'; address: string }
)
export type CsvColumns = { asset: number; amount: number; account: number | null }
export type BalanceCsv = { headers: string[]; rows: string[][]; suggested: CsvColumns }
export type ImportStorage = Pick<Storage, 'getItem' | 'setItem'>
export const MAX_IMPORT_BYTES = 256 * 1024
const MAX_HOLDINGS = 1000
const PROVIDERS = ['coinbase', 'binance', 'bitget', 'kraken', 'other']
const decimalPattern = /^(?:0|[1-9]\d{0,39})(?:\.\d{1,30})?$/
const normalizedHeader = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')
const secretHeader = /(?:secret|privatekey|recovery|mnemonic|password|passphrase|apikey|accesstoken|refreshtoken|authorization)/
const transactionHeader = /^(?:transactiontype|transactionid|txid|refid|tradeid|orderid|side|operation|fee|fees|costbasis|proceeds)$/

function fail(message: string): never { throw new Error(message) }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Invalid account data.')
  return value as Record<string, unknown>
}
function text(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
    fail(`Invalid ${field}.`)
  return value.trim()
}
function quantity(value: unknown): string {
  if (typeof value !== 'string' || !decimalPattern.test(value.trim()))
    fail('Balances must be non-negative decimal text, without commas, signs or exponents.')
  return value.trim().replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}
function asset(value: unknown): string {
  const result = text(value, 24, 'asset').toUpperCase()
  if (!/^[A-Z0-9][A-Z0-9._-]{0,23}$/.test(result)) fail('Use an asset symbol, such as BTC or USDC.')
  return result
}
function holdings(value: unknown): ImportedHolding[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_HOLDINGS) fail('Import between 1 and 1000 balance rows.')
  const seen = new Set<string>()
  return value.map(entry => {
    const row = object(entry)
    const result = { asset: asset(row.asset), amount: quantity(row.amount), account: text(row.account, 100, 'account label') }
    const key = JSON.stringify([result.account, result.asset])
    if (seen.has(key)) fail('Duplicate asset in the same account. Use a distinct account column or one total balance per asset.')
    seen.add(key)
    return result
  })
}
function timestamp(value: unknown): string {
  const result = text(value, 30, 'date')
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(result) ||
      !Number.isFinite(Date.parse(result)) || new Date(result).toISOString() !== result) fail('Invalid date.')
  return result
}
export function snapshotDate(value: string, now = Date.now()): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) fail('Choose the date of the balance snapshot.')
  const date = timestamp(`${value}T00:00:00.000Z`)
  if (Date.parse(date) > now) fail('The balance snapshot cannot be in the future.')
  return date
}

/** RFC4180-style CSV only. Never evaluates formulas or tries to reconstruct holdings from trades. */
export function parseBalanceCsv(input: string): BalanceCsv {
  if (new TextEncoder().encode(input).length > MAX_IMPORT_BYTES) fail('Choose a CSV smaller than 256 KiB.')
  const source = input.replace(/^\uFEFF/, '')
  if (/\u0000/.test(source)) fail('Choose a UTF-8 CSV file.')
  const rows: string[][] = []
  let row: string[] = [], cell = '', quoted = false, closed = false
  const finishCell = () => {
    if (cell.length > 2048 || row.length >= 40) fail('The CSV contains an oversized cell or too many columns.')
    row.push(cell.trim()); cell = ''; closed = false
  }
  const finishRow = () => {
    finishCell()
    if (row.some(Boolean)) rows.push(row)
    row = []
    if (rows.length > MAX_HOLDINGS + 1) fail('Import at most 1000 balance rows.')
  }
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') { cell += '"'; i++ }
      else if (ch === '"') { quoted = false; closed = true }
      else cell += ch
    } else if (ch === ',') finishCell()
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i++
      finishRow()
    } else if (ch === '"' && !cell && !closed) quoted = true
    else if (closed || ch === '"') fail('The CSV contains malformed quotes.')
    else cell += ch
  }
  if (quoted) fail('The CSV has an unclosed quoted field.')
  if (cell || row.length || closed) finishRow()
  if (rows.length < 2) fail('Include a header row and at least one asset balance.')
  const headers = rows.shift()!.map(value => text(value, 100, 'column heading'))
  const normalized = headers.map(normalizedHeader)
  if (new Set(normalized).size !== headers.length) fail('The CSV has duplicate column headings.')
  if (normalized.some(value => secretHeader.test(value))) fail('Credential files are not supported. Select a balance-only file.')
  if (normalized.some(value => transactionHeader.test(value)))
    fail('This looks like transaction history. Export a balance snapshot; trade amounts are not current holdings.')
  if (rows.some(values => values.length !== headers.length)) fail('Every CSV row must have the same columns as the header.')
  // Reject formulas in every column, including fields the user does not map.
  if (rows.some(values => values.some(value => /^[=+@]/.test(value) || /[\u0000-\u001f\u007f]/.test(value))))
    fail('Formula cells and control characters are not supported.')
  const find = (names: string[]) => {
    for (const name of names) {
      const index = normalized.indexOf(name)
      if (index >= 0) return index
    }
    return -1
  }
  const account = find(['account', 'wallet', 'portfolio'])
  return { headers, rows, suggested: {
    // Kraken documents Currency/Symbol, Wallet, Quantity and fiat valuation
    // fields. Prefer the symbol and native quantity, never Total Value (USD).
    asset: find(['symbol', 'currencysymbol', 'asset', 'currency', 'coin']),
    amount: find(['balance', 'quantity', 'total', 'amount']),
    account: account < 0 ? null : account,
  } }
}

function base(accountScope: string, provider: ExchangeProvider, label: string, now = Date.now()): ImportBase {
  if (!PROVIDERS.includes(provider)) fail('Select a supported platform label.')
  return { version: 1, id: crypto.randomUUID(), accountScope: text(accountScope, 256, 'workspace'),
    provider, label: text(label, 80, 'import label'), importedAt: new Date(now).toISOString(), canSign: false, canTrade: false }
}
export function importBalanceCsv(input: {
  csv: BalanceCsv; columns: CsvColumns; accountScope: string; provider: ExchangeProvider;
  label: string; date: string; now?: number
}): ImportedExchangeRecord {
  const { csv, columns } = input
  const selected = [columns.asset, columns.amount, ...(columns.account === null ? [] : [columns.account])]
  if (selected.some(index => !Number.isInteger(index) || index < 0 || index >= csv.headers.length) ||
      new Set(selected).size !== selected.length) fail('Choose distinct asset, balance and optional account columns.')
  return { ...base(input.accountScope, input.provider, input.label, input.now),
    kind: 'statement', asOf: snapshotDate(input.date, input.now),
    holdings: holdings(csv.rows.map(row => ({
      asset: row[columns.asset], amount: row[columns.amount],
      account: columns.account === null ? 'Portfolio' : row[columns.account],
    }))),
  }
}
export function importWatchAddress(input: {
  accountScope: string; provider: ExchangeProvider; label: string;
  network: 'solana-mainnet' | 'ethereum-mainnet'; address: string
}): ImportedExchangeRecord {
  let address = input.address.trim()
  if (input.network === 'solana-mainnet') {
    try { if (address.length > 44 || bs58.decode(address).length !== 32) fail('Invalid public Solana address.') }
    catch { fail('Enter a valid public Solana address.') }
  } else if (input.network === 'ethereum-mainnet') {
    try { address = getAddress(address) } catch { fail('Enter a valid Ethereum address, including its checksum when mixed-case.') }
  } else fail('Select Ethereum mainnet or Solana mainnet.')
  return { ...base(input.accountScope, input.provider, input.label), kind: 'watch-address', network: input.network, address }
}

export function validateExchangeImport(value: unknown, accountScope: string): ImportedExchangeRecord {
  const v = object(value)
  if (v.version !== 1 || v.accountScope !== accountScope || v.canSign !== false || v.canTrade !== false)
    fail('The saved import does not belong to this read-only workspace.')
  const common: ImportBase = {
    version: 1, id: text(v.id, 100, 'import identifier'), accountScope,
    provider: v.provider as ExchangeProvider, label: text(v.label, 80, 'import label'),
    importedAt: timestamp(v.importedAt), canSign: false, canTrade: false,
  }
  if (!PROVIDERS.includes(common.provider)) fail('Unknown saved platform.')
  if (v.kind === 'watch-address') {
    const checked = importWatchAddress({ ...common, address: text(v.address, 100, 'address'), network: v.network as 'solana-mainnet' })
    return { ...checked, ...common }
  }
  if (v.kind === 'statement') return { ...common, kind: 'statement', asOf: timestamp(v.asOf), holdings: holdings(v.holdings) }
  if (v.kind === 'authorized-account' && common.provider === 'coinbase')
    return { ...common, kind: 'authorized-account', asOf: timestamp(v.asOf),
      providerAccountId: text(v.providerAccountId, 100, 'provider account'), holdings: holdings(v.holdings) }
  return fail('Unsupported saved import.')
}

const storageKey = (scope: string) => `pdao-exchange-imports-v1:${encodeURIComponent(text(scope, 256, 'workspace'))}`
export function readExchangeImports(storage: ImportStorage, accountScope: string): ImportedExchangeRecord[] {
  const raw = storage.getItem(storageKey(accountScope))
  if (raw === null) return []
  if (raw.length > MAX_IMPORT_BYTES * 4) fail('Saved imports exceed the storage limit.')
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed) || parsed.length > 20) fail('Saved imports are invalid.')
  return parsed.map(value => validateExchangeImport(value, accountScope))
}
export function saveExchangeImport(storage: ImportStorage, scope: string, record: ImportedExchangeRecord): ImportedExchangeRecord[] {
  const checked = validateExchangeImport(record, scope)
  const records = readExchangeImports(storage, scope)
  const identity = (item: ImportedExchangeRecord) => JSON.stringify(
    item.kind === 'watch-address' ? [item.kind, item.network, item.address]
      : [item.kind, item.provider, item.kind === 'authorized-account' ? item.providerAccountId : item.label],
  )
  // Refresh/replace a snapshot rather than add it to the old balance.
  const index = records.findIndex(item => identity(item) === identity(checked))
  if (index >= 0) records[index] = { ...checked, id: records[index].id }
  else records.push(checked)
  if (records.length > 20) fail('Remove an import before adding another. This workspace supports 20 imports.')
  const serialized = JSON.stringify(records)
  if (serialized.length > MAX_IMPORT_BYTES * 4) fail('Saved imports exceed the storage limit.')
  storage.setItem(storageKey(scope), serialized)
  return records
}
export function removeExchangeImport(storage: ImportStorage, scope: string, id: string): ImportedExchangeRecord[] {
  const records = readExchangeImports(storage, scope).filter(item => item.id !== id)
  storage.setItem(storageKey(scope), JSON.stringify(records))
  return records
}

/** Cancelled or obsolete file/provider reads must never publish to a new workspace. */
export function createImportRequestGuard() {
  let generation = 0
  let controller: AbortController | null = null
  return {
    begin(scope: string) {
      controller?.abort()
      controller = new AbortController()
      const current = ++generation, signal = controller.signal
      return { signal, assertCurrent(nextScope: string) {
        signal.throwIfAborted()
        if (current !== generation || scope !== nextScope) fail('The import workspace changed. Start again.')
      } }
    },
    cancel() { generation++; controller?.abort(); controller = null },
  }
}
