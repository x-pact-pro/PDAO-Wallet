'use strict'

// Helius Mainnet SPR wire schema. Bundle without client SDKs or signing primitives.
const methods = new Set([
  'getEncryptedUtxosByTags', 'getShieldedTransactionsByTags', 'getShieldedTransactionsBySignature',
  'getShieldedTransactionsByNullifiers', 'getMerkleProofs', 'getNonInclusionProofs', 'getUserRecords',
])
const BATCH_LIMIT = 16
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const fieldOrder = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
const uint = (value, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= 0 && value <= max
const uint16 = value => uint(value, 65535)
const fields = (object, allowed) => object !== null && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).every(key => allowed.includes(key))
const list = (value, check, min, max) => Array.isArray(value) && value.length >= min && value.length <= max && value.every(check)
const optional = (value, check) => value == null || check(value)

// Decode only bounded, canonical fixed-width Base58 values. Count leading zero bytes explicitly.
function base58(value, width) {
  if (typeof value !== 'string' || value.length < width || value.length > Math.ceil(width * 1.366)) return null
  let number = 0n
  for (const digit of value) {
    const index = alphabet.indexOf(digit)
    if (index < 0) return null
    number = number * 58n + BigInt(index)
  }
  const leading = value.match(/^1*/)[0].length
  const bytes = number ? Math.ceil(number.toString(16).length / 2) : 0
  return leading + bytes === width ? number : null
}
const hash = value => base58(value, 32) !== null
const signature = value => base58(value, 64) !== null
const field = value => { const n = base58(value, 32); return n !== null && n < fieldOrder }
const base64 = value => typeof value === 'string' && Buffer.from(value, 'base64').toString('base64') === value

// Protocol cursors are passed through verbatim. The slot/signature pair orders tied slots by raw bytes.
function cursor(value) {
  if (typeof value !== 'string' || value.length > 112) return null
  const parts = /^1:(0|[1-9][0-9]{0,19}):([1-9A-HJ-NP-Za-km-z]{64,88})$/.exec(value)
  if (!parts || BigInt(parts[1]) > 0xffffffffffffffffn) return null
  const sig = base58(parts[2], 64)
  return sig === null ? null : { slot: BigInt(parts[1]), sig }
}
const slotBounds = ['gt', 'gte', 'lt', 'lte']
function validFilters(value) {
  return fields(value, ['slot']) && optional(value.slot, slot =>
    fields(slot, slotBounds) && Object.values(slot).every(n => optional(n, uint)))
}
const pageControls = ['paginationToken', 'minContextSlot', 'limit', 'filters']

function requestParams(method, body) {
  if (!fields(body, ['params']) || !body.params || typeof body.params !== 'object' || Array.isArray(body.params)) return null
  const p = body.params
  switch (method) {
    case 'getUserRecords':
      return fields(p, ['owners']) && list(p.owners, hash, 1, BATCH_LIMIT) ? p : null
    case 'getShieldedTransactionsBySignature':
      return fields(p, ['txSignature']) && signature(p.txSignature) ? p : null
    case 'getMerkleProofs':
    case 'getNonInclusionProofs':
      return fields(p, ['treeAccount', 'leaves']) && hash(p.treeAccount) && list(p.leaves, field, 1, BATCH_LIMIT) ? p : null
    case 'getShieldedTransactionsByNullifiers':
      if (!fields(p, ['nullifiers', ...pageControls]) || !list(p.nullifiers, hash, 1, BATCH_LIMIT)) return null
      break
    case 'getEncryptedUtxosByTags':
    case 'getShieldedTransactionsByTags':
      if (!fields(p, ['tags', 'ringProgramId', ...pageControls]) || !optional(p.ringProgramId, hash) ||
          !list(p.tags, hash, p.ringProgramId ? 0 : 1, BATCH_LIMIT)) return null
      break
    default: return null
  }
  const limit = p.limit ?? BATCH_LIMIT
  if (!uint(limit, BATCH_LIMIT) || !limit || !optional(p.paginationToken, cursor) ||
      !optional(p.minContextSlot, uint) || !optional(p.filters, validFilters)) return null
  return { ...p, limit }
}

function units(p) {
  return Math.max(1, p.limit ?? 0, p.tags?.length ?? 0, p.nullifiers?.length ?? 0,
    p.owners?.length ?? 0, (p.leaves?.length ?? 0) * 16)
}
// The official reader also accepts lossless decimal strings for block time and root sequence.
function wideInteger(value, min, max) {
  if (!(Number.isSafeInteger(value) || (typeof value === 'string' && value.length <= 20 && /^(?:0|-?[1-9]\d*)$/.test(value)))) return false
  const n = BigInt(value)
  return n >= min && n <= max
}
function validContext(c) {
  return fields(c, ['slot', 'blockTime']) && uint(c.slot) && wideInteger(c.blockTime, -(1n << 63n), (1n << 63n) - 1n)
}
function output(o) {
  if (!fields(o, ['viewTag', 'outputContext', 'payload']) || !hash(o.viewTag) || !base64(o.payload)) return false
  const c = o.outputContext
  return fields(c, ['treeId', 'tree', 'hash', 'leafIndex']) && uint16(c.treeId) && hash(c.tree) && hash(c.hash) && uint(c.leafIndex)
}
const headerKeys = ['slot', 'txSignature', 'txViewingPk', 'salt']
function header(row, slot, sig) {
  return wideInteger(row.slot, 0n, 0xffffffffffffffffn) && BigInt(row.slot) === BigInt(slot) &&
    row.txSignature === sig && optional(row.txViewingPk, base64) && optional(row.salt, base64)
}
function validEvent(e, slot, sig) {
  return fields(e, [...headerKeys, 'eventIndex', 'outputSlots', 'messages', 'nullifiers', 'proofless', 'ringConfig', 'ringProgramId']) &&
    header(e, slot, sig) && (e.eventIndex === undefined || uint16(e.eventIndex)) && typeof e.proofless === 'boolean' &&
    optional(e.ringConfig, hash) && optional(e.ringProgramId, hash) && Array.isArray(e.outputSlots) && e.outputSlots.every(output) &&
    Array.isArray(e.nullifiers) && e.nullifiers.every(hash) && Array.isArray(e.messages) &&
    e.messages.every(m => fields(m, ['viewTag', 'payload']) && hash(m.viewTag) && base64(m.payload))
}

function matchesGroup(g, p, encrypted) {
  if (encrypted) return Array.isArray(g.outputs) && g.outputs.length > 0 && g.outputs.every(o =>
    fields(o, [...headerKeys, 'outputSlot']) && header(o, g.slot, g.signature) && output(o.outputSlot) &&
    (!p.tags.length || p.tags.includes(o.outputSlot.viewTag)))
  if (!Array.isArray(g.events) || !g.events.length) return false
  let lastIndex = -1
  for (const e of g.events) {
    if (!validEvent(e, g.slot, g.signature)) return false
    if (e.eventIndex !== undefined) {
      if (e.eventIndex <= lastIndex) return false
      lastIndex = e.eventIndex
    }
  }
  // A tag/nullifier selects the transaction, which can also contain unrelated events.
  if (p.nullifiers) return g.events.some(e => e.nullifiers.some(n => p.nullifiers.includes(n)))
  // An indexed ring config can exist before its program registration has been resolved.
  return g.events.some(e => (!p.ringProgramId || (e.ringProgramId ? p.ringProgramId === e.ringProgramId : Boolean(e.ringConfig))) &&
    (!p.tags.length || e.outputSlots.some(o => p.tags.includes(o.viewTag)) || e.messages.some(m => p.tags.includes(m.viewTag))))
}
function validPage(r, p, encrypted) {
  if (!fields(r, ['context', 'data', 'paginationToken', 'outputTreeId']) || !optional(r.outputTreeId, uint16) ||
      !Array.isArray(r.data) || r.data.length > p.limit) return false
  let previous = cursor(p.paginationToken)
  const bounds = p.filters?.slot ?? {}
  if (r.context.slot < (p.minContextSlot ?? 0) || (previous && BigInt(r.context.slot) < previous.slot) ||
      r.context.slot < (bounds.gt ?? 0) || r.context.slot < (bounds.gte ?? 0) - 1) return false
  for (const g of r.data) {
    if (!fields(g, ['slot', 'signature', encrypted ? 'outputs' : 'events']) || !uint(g.slot) || g.slot > r.context.slot ||
        (bounds.gt != null && g.slot <= bounds.gt) || (bounds.gte != null && g.slot < bounds.gte) ||
        (bounds.lt != null && g.slot >= bounds.lt) || (bounds.lte != null && g.slot > bounds.lte)) return false
    const sig = base58(g.signature, 64)
    const slot = BigInt(g.slot)
    if (sig === null || (previous && (slot < previous.slot || (slot === previous.slot && sig <= previous.sig))) ||
        !matchesGroup(g, p, encrypted)) return false
    previous = { slot, sig }
  }
  const last = r.data.at(-1)
  return r.paginationToken === null || Boolean(last && r.paginationToken === `1:${last.slot}:${last.signature}`)
}

function validRecord(row, owner) {
  if (row === null) return true
  if (!fields(row, ['owner', 'nullifierPubkey', 'viewingPubkey', 'mergeEncryption']) || row.owner !== owner ||
      !hash(row.nullifierPubkey) || !base64(row.viewingPubkey) || ![0, 1].includes(row.mergeEncryption)) return false
  const bytes = Buffer.from(row.viewingPubkey, 'base64')
  return bytes.length === 33 && bytes[0] === 4 && BigInt(`0x${bytes.subarray(1).reverse().toString('hex')}`) < (1n << 255n) - 19n
}
function validProof(row, p, i, inclusion, slot) {
  const extra = inclusion ? ['leafIndex'] : ['lowElement', 'highElement', 'lowElementIndex', 'highElementIndex']
  if (!fields(row, ['leaf', 'merkleContext', 'path', 'root', 'rootSeq', 'rootIndex', ...extra]) || row.leaf !== p.leaves[i] ||
      !fields(row.merkleContext, ['tree', 'treeType']) || row.merkleContext.tree !== p.treeAccount ||
      !uint16(row.merkleContext.treeType) || !hash(row.root) || !uint16(row.rootIndex) ||
      !wideInteger(row.rootSeq, 0n, 0xffffffffffffffffn) || !list(row.path, hash, 1, 64)) return false
  if (inclusion) return uint(row.leafIndex) && BigInt(row.rootSeq) <= BigInt(slot)
  const low = base58(row.lowElement, 32), high = base58(row.highElement, 32), leaf = base58(row.leaf, 32)
  return low !== null && high !== null && low < leaf && leaf < high && uint(row.lowElementIndex) &&
    uint(row.highElementIndex) && row.lowElementIndex !== row.highElementIndex
}
function validResult(method, p, r) {
  if (!validContext(r?.context)) return false
  if (p.leaves) return fields(r, ['context', 'proofs']) && Array.isArray(r.proofs) && r.proofs.length === p.leaves.length &&
    r.proofs.every((row, i) => validProof(row, p, i, method === 'getMerkleProofs', r.context.slot))
  if (p.owners) return fields(r, ['context', 'records']) && Array.isArray(r.records) && r.records.length === p.owners.length &&
    r.records.every((row, i) => validRecord(row, p.owners[i]))
  if (p.txSignature) return fields(r, ['context', 'transactions', 'outputTreeId']) && optional(r.outputTreeId, uint16) &&
    Array.isArray(r.transactions) && r.transactions.every((item, i) =>
      fields(item, ['eventIndex', 'transaction']) && uint16(item.eventIndex) && (i === 0 || item.eventIndex > r.transactions[i - 1].eventIndex) &&
      wideInteger(item.transaction?.slot, 0n, BigInt(r.context.slot)) && validEvent(item.transaction, item.transaction.slot, p.txSignature) &&
      (item.transaction.eventIndex === undefined || item.transaction.eventIndex === item.eventIndex))
  return validPage(r, p, method === 'getEncryptedUtxosByTags')
}

module.exports = { methods, requestParams, validResult, units }
