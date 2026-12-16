import { getAddress, TypedDataEncoder } from 'ethers'
import type { TypedDataDomain, TypedDataField } from 'ethers'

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
  digest: string
}>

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
  const output: Record<string, TypedDataField[]> = {}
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
    try { chainId = BigInt(domain.chainId as string | number | bigint) } catch { throw new Error('The signature chain is invalid.') }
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
    delete types.EIP712Domain
  }
  if (!types[payload.primaryType]) throw new Error('The typed signature action is missing its schema.')
  const message = record(payload.message, 'signature message')
  let digest: string
  try { digest = TypedDataEncoder.hash(domain, types, message) }
  catch { throw new Error('PDAO could not validate the typed signature request.') }

  return {
    signer, domain, types, message, primaryType: payload.primaryType,
    payloadJson: JSON.stringify({ domain: rawDomain, types: payload.types, primaryType: payload.primaryType, message }, null, 2),
    domainName: typeof domain.name === 'string' && domain.name.trim() ? domain.name.trim() : 'Unnamed application',
    ...(verifyingContract && { verifyingContract }), ...(chainId !== undefined && { chainId }), digest,
  }
}
