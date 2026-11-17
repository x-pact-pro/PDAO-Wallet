/**
 * PrivatePAY x402 quote boundary. These checks only validate quote metadata;
 * they never authorize, sign, verify or settle a payment.
 */
const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
const USDC_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
export interface VerifiedPrivatePayChallenge {
  paymentId: string
  amountBaseUnits: string
  payTo: string
  providerTransaction: string
  resourceUrl: string
}
export function inspectPrivatePayChallenge(required: unknown, exactUsdcUnits: string, expectedJobId: string): VerifiedPrivatePayChallenge {
  if (!/^\d+$/.test(exactUsdcUnits) || BigInt(exactUsdcUnits) <= 0n) throw new Error('Expected exact USDC quote units are invalid')
  const root = object(required)
  const accepts = root.accepts
  if (!Array.isArray(accepts) || accepts.length !== 1) throw new Error('Exactly one x402 payment option is required')
  const accepted = object(accepts[0])
  const extra = object(accepted.extra)
  if (accepted.scheme !== 'exact-magicblock') throw new Error('PrivatePAY requires the MagicBlock private x402 scheme')
  if (accepted.network !== SOLANA_MAINNET) throw new Error('PrivatePAY quote must target Solana Mainnet')
  if (accepted.asset !== USDC_MAINNET) throw new Error('PrivatePAY quote must use the exact Mainnet USDC mint')
  if (accepted.amount !== exactUsdcUnits) throw new Error('PrivatePAY amount differs from the exact service quote')
  if (extra.cluster !== 'mainnet-private' || extra.settlement !== 'ephemeral-rollup')
    throw new Error('Provider did not attest the reviewed private settlement rail')
  const paymentId = extra.paymentId
  if (typeof paymentId !== 'string' || !/^[a-f0-9]{64}$/.test(paymentId))
    throw new Error('Invalid or missing MagicBlock payment ID')
  const providerTransaction = extra.transaction
  if (typeof providerTransaction !== 'string' || !/^[A-Za-z0-9+/_=-]{4,200000}$/.test(providerTransaction))
    throw new Error('Provider payment transaction is missing or malformed')
  const payTo = accepted.payTo
  if (typeof payTo !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payTo))
    throw new Error('Missing provider payment ingress address')
  const resource = object(root.resource)
  const resourceUrl = resource.url
  if (typeof resourceUrl !== 'string') throw new Error('Missing x402 payment resource')
  const url = new URL(resourceUrl)
  if (url.protocol !== 'https:' || url.origin !== 'https://agents.privatedao.org')
    throw new Error('The x402 resource is outside the authenticated Agent Exchange host')
  if (!url.pathname.startsWith('/api/jobs/' + encodeURIComponent(expectedJobId) + '/'))
    throw new Error('PrivatePAY challenge is not bound to this exchange job')
  return { paymentId, amountBaseUnits: exactUsdcUnits, payTo, providerTransaction, resourceUrl }
}
