import { createHash } from 'node:crypto'

export function documentId(table, id) {
  if (typeof table !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(table)) throw new Error('invalid_logical_table')
  if (typeof id !== 'string' || id.length < 1 || id.length > 1024) throw new Error('invalid_item_id')
  return createHash('sha256').update(table).update('\0').update(id).digest('hex')
}

export function shouldApplyStreamRecord(previous, sequence) {
  if (previous?.sourceAuthority === 'gcp') return false
  const previousSequence = previous?.sourceSequence
  if (typeof previousSequence !== 'string' || !/^\d+$/.test(previousSequence)) return true
  return BigInt(previousSequence) < BigInt(sequence)
}

export function parseTableMap(raw) {
  let value
  try { value = JSON.parse(raw || '{}') } catch { throw new Error('invalid_table_map_json') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_table_map')
  const entries = Object.entries(value)
  if (!entries.length || entries.length > 32) throw new Error('invalid_table_map_size')
  const result = new Map()
  for (const [physical, logical] of entries) {
    if (!/^PrivateDAOAgentExchange-[A-Za-z0-9-]{1,100}$/.test(physical) ||
        typeof logical !== 'string' || !/^[A-Za-z][A-Za-z0-9]{1,40}$/.test(logical))
      throw new Error('invalid_table_map_entry')
    result.set(physical, logical)
  }
  return result
}

export function tableFromArn(arn) {
  return typeof arn === 'string' ? arn.match(/:table\/([^/]+)\//)?.[1] || '' : ''
}

export function firestoreSafe(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('invalid_number')
    return value
  }
  if (typeof value === 'bigint') return value.toString()
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value)
  if (value instanceof Set) return [...value].map(firestoreSafe)
  if (Array.isArray(value)) return value.map(firestoreSafe)
  if (typeof value === 'object') {
    if (typeof value.value === 'string' && value.constructor?.name === 'NumberValue') {
      // DynamoDB numbers are arbitrary precision. Keep wrapped values as their
      // canonical decimal string so balances, fees, and sequence data never
      // pass through JavaScript's lossy IEEE-754 number representation.
      return value.value
    }
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, firestoreSafe(entry)]))
  }
  throw new Error('unsupported_value')
}
