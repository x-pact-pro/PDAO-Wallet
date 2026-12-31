import { getAddress, getBigInt } from 'ethers'
import type { TypedDataDomain, TypedDataField } from 'ethers'
import { snapshotEvmTypedData } from '../lib/evmTypedDataSnapshot'

const DOMAIN_TYPES: Readonly<Record<string, string>> = {
  name: 'string', version: 'string', chainId: 'uint256', verifyingContract: 'address', salt: 'bytes32',
}
const DOMAIN_KEYS = new Set(Object.keys(DOMAIN_TYPES))

export type EvmTypedDataReview = Readonly<{
  signer: string
  domain: TypedDataDomain
  types: Record<string, TypedDataField[]>
  message: Record<string, unknown>
  primaryType: string
  payloadJson: string
  domainName: string
  verifyingContract?: string
  chainId?: bigint
  reviewFields: readonly Readonly<{ path: string; label: string; value: string }>[]
  signerMismatch: readonly string[]
  warnings: readonly string[]
  potentialAuthorization: boolean
  digest: string
}>

const REVIEW_FIELD_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(owner|from|holder|account|signer|authorizer)$/i, 'Signed account'],
  [/(spender|operator|delegate|authorized|authori[sz]ed)/i, 'Spender or delegate'],
  [/(token|asset|currency|mint|coin)/i, 'Token or asset'],
  [/(amount|value|allowance|limit|quantity|units)/i, 'Amount or allowance (raw units)'],
  [/nonce/i, 'Nonce'],
  [/(deadline|expiry|expiration|validuntil|validafter|notafter)/i, 'Validity'],
]

function reviewMessageFields(
  message: Record<string, unknown>, types: Record<string, TypedDataField[]>, primaryType: string,
): { fields: { path: string; label: string; value: string }[]; signerFields: { path: string; value: string }[]; hasNonce: boolean; hasExpiry: boolean; potentialAuthorization: boolean } {
  const fields: { path: string; label: string; value: string }[] = []
  const signerFields: { path: string; value: string }[] = []
  let hasNonce = false
  let hasExpiry = false
  let potentialAuthorization = /permit|approval|authori[sz]ation/i.test(primaryType)
  const maxItems = 24

  function visit(value: unknown, typeName: string, path: string, depth: number): void {
    if (depth > 8 || fields.length >= maxItems) return
    const fieldsForType = types[typeName]
    if (fieldsForType && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const field of fieldsForType) {
        if (fields.length >= maxItems) break
        const child = (value as Record<string, unknown>)[field.name]
        const childPath = path ? `${path}.${field.name}` : field.name
        let baseType = field.type
        while (/\[\d*\]$/.test(baseType)) baseType = baseType.replace(/\[\d*\]$/, '')
        if (types[baseType]) {
          if (Array.isArray(child)) {
            child.slice(0, maxItems - fields.length).forEach((entry, index) => visit(entry, baseType, `${childPath}[${index}]`, depth + 1))
          } else visit(child, baseType, childPath, depth + 1)
          continue
        }
        const lowerName = field.name.toLowerCase()
        if (/nonce/.test(lowerName)) hasNonce = true
        if (/(deadline|expiry|expiration|validuntil|validafter|notafter)/.test(lowerName)) hasExpiry = true
        if (/(spender|operator|delegate|allowance)/.test(lowerName)) potentialAuthorization = true
        if (/^(owner|from|holder|account|signer|authorizer)$/i.test(field.name) && /^address(?:\[|$)/.test(field.type)) {
          const addresses = Array.isArray(child) ? child : [child]
          for (const entry of addresses) if (typeof entry === 'string' && /^0x[\da-f]{40}$/i.test(entry)) signerFields.push({ path: childPath, value: entry })
        }
        const label = REVIEW_FIELD_LABELS.find(([pattern]) => pattern.test(field.name))?.[1]
        if (!label || child === undefined || child === null || typeof child === 'object') continue
        const rendered = typeof child === 'string' ? child : String(child)
        if (rendered.length > 160) continue
        fields.push({ path: childPath, label, value: rendered })
      }
    }
  }

  visit(message, primaryType, '', 0)
  return { fields, signerFields, hasNonce, hasExpiry, potentialAuthorization }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`The ${label} is invalid.`)
  return value as Record<string, unknown>
}

function address(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^0x[\da-f]{40}$/i.test(value)) throw new Error(`The ${label} address is invalid.`)
  try { return getAddress(value) } catch { throw new Error(`The ${label} address is invalid.`) }
}

function normalizeTypes(value: unknown): Record<string, TypedDataField[]> {
  const input = record(value, 'typed data schema')
  if (Object.keys(input).length > 64) throw new Error('The typed data schema is too large.')
  const output: Record<string, TypedDataField[]> = Object.create(null)
  let fieldCount = 0
  for (const [name, rawFields] of Object.entries(input)) {
    if (!/^[A-Za-z_][A-Za-z\d_]{0,63}$/.test(name) || !Array.isArray(rawFields) || rawFields.length > 64) {
      throw new Error('The typed data schema is invalid.')
    }
    output[name] = rawFields.map(field => {
      const item = record(field, 'typed data field')
      if (Object.keys(item).length !== 2 || typeof item.name !== 'string' || !/^[A-Za-z_][A-Za-z\d_]{0,63}$/.test(item.name)
        || typeof item.type !== 'string' || item.type.length > 128) throw new Error('The typed data schema is invalid.')
      fieldCount += 1
      if (fieldCount > 256) throw new Error('The typed data schema is too large.')
      return { name: item.name, type: item.type }
    })
  }
  return output
}

export function inspectEvmTypedDataRequest(params: unknown[], selectedAccount: string | undefined, selectedChainId: string): EvmTypedDataReview {
  if (params.length !== 2) throw new Error('The website sent an invalid typed signature request.')
  const signer = address(params[0], 'signing account')
  if (selectedAccount && signer.toLowerCase() !== selectedAccount.toLowerCase()) throw new Error('The signing account does not match the selected PDAO wallet.')
  const rawPayload = params[1]
  const encoded = typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload)
  if (!encoded || encoded.length > 16_384) throw new Error('The typed signature request is too large to review safely.')

  let parsed: unknown
  try { parsed = JSON.parse(encoded) } catch { throw new Error('The website sent malformed typed signature data.') }
  const payload = record(parsed, 'typed signature request')
  if (Object.keys(payload).length !== 4 || !Object.hasOwn(payload, 'domain') || !Object.hasOwn(payload, 'types')
    || !Object.hasOwn(payload, 'primaryType') || !Object.hasOwn(payload, 'message')) {
    throw new Error('The website sent an incomplete typed signature request.')
  }
  if (typeof payload.primaryType !== 'string' || !/^[A-Za-z_][A-Za-z\d_]{0,63}$/.test(payload.primaryType)) {
    throw new Error('The typed signature action is invalid.')
  }
  const rawDomain = record(payload.domain, 'signature domain')
  if (Object.keys(rawDomain).some(key => !DOMAIN_KEYS.has(key))) throw new Error('The signature domain contains unsupported fields.')
  const domain: TypedDataDomain = { ...rawDomain } as TypedDataDomain
  if (typeof domain.name === 'string' && domain.name.length > 256 || typeof domain.version === 'string' && domain.version.length > 64) {
    throw new Error('The signature domain is too large.')
  }
  let chainId: bigint | undefined
  if (domain.chainId !== undefined) {
    if (domain.chainId === null) throw new Error('The signature chain is invalid.')
    try { chainId = getBigInt(domain.chainId) } catch { throw new Error('The signature chain is invalid.') }
    if (chainId !== BigInt(selectedChainId)) throw new Error('Switch to the network named by this signature request before signing.')
    domain.chainId = chainId
  }
  let verifyingContract: string | undefined
  if (domain.verifyingContract !== undefined) {
    verifyingContract = address(domain.verifyingContract, 'verifying contract')
    domain.verifyingContract = verifyingContract
  }

  const types = normalizeTypes(payload.types)
  const suppliedDomainFields = types.EIP712Domain
  if (suppliedDomainFields) {
    const domainFields = suppliedDomainFields.map(field => field.name)
    const expectedFields = Object.keys(rawDomain)
    if (domainFields.length !== expectedFields.length || expectedFields.some(key => !domainFields.includes(key))
      || suppliedDomainFields.some(field => DOMAIN_TYPES[field.name] !== field.type)) {
      throw new Error('The signature domain schema does not match its domain values.')
    }
  }
  if (!types[payload.primaryType]) throw new Error('The typed signature action is missing its schema.')
  const message = record(payload.message, 'signature message')
  const snapshot = snapshotEvmTypedData(domain, types, message, payload.primaryType)
  const messageReview = reviewMessageFields(snapshot.message, snapshot.types, snapshot.primaryType)
  const signerMismatch = selectedAccount
    ? messageReview.signerFields.filter(field => field.value.toLowerCase() !== selectedAccount.toLowerCase()).map(field => field.path)
    : []
  const warnings: string[] = []
  if (domain.chainId === undefined) warnings.push('This signature does not bind itself to a specific network.')
  if (!verifyingContract) warnings.push('This signature does not name a verifying contract.')
  if (!messageReview.hasNonce) warnings.push('No signed nonce is visible; replay protection depends on the application or contract.')
  if (!messageReview.hasExpiry) warnings.push('No signed expiry is visible; the signature may remain valid until the application or contract invalidates it.')
  if (messageReview.potentialAuthorization) warnings.unshift('This signature may grant token or contract permissions. Verify the spender and raw amount before signing.')

  return Object.freeze({
    signer, ...snapshot,
    domainName: typeof domain.name === 'string' && domain.name.trim() ? domain.name.trim() : 'Unnamed application',
    ...(verifyingContract && { verifyingContract }), ...(chainId !== undefined && { chainId }),
    reviewFields: Object.freeze(messageReview.fields.map(field => Object.freeze(field))),
    signerMismatch: Object.freeze(signerMismatch), warnings: Object.freeze(warnings),
    potentialAuthorization: messageReview.potentialAuthorization,
  })
}
