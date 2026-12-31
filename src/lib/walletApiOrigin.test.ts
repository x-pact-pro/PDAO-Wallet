import { describe, expect, it } from 'vitest'
import { AWS_WALLET_API_ORIGIN, GCP_WALLET_API_ORIGIN, resolveWalletApiOrigin } from './walletApiOrigin'

describe('Wallet API origin selection', () => {
  it.each([AWS_WALLET_API_ORIGIN, GCP_WALLET_API_ORIGIN])('accepts the reviewed endpoint %s', origin => {
    expect(resolveWalletApiOrigin(origin)).toBe(origin)
  })

  it.each([
    'http://unified-pdao-gateway-a5j8coow.uc.gateway.dev',
    `${GCP_WALLET_API_ORIGIN}/`,
    `${GCP_WALLET_API_ORIGIN}/v1`,
    `${GCP_WALLET_API_ORIGIN}.evil.invalid`,
    'https://user@example.com',
    '',
    null,
  ])('rejects unreviewed or non-origin input: %s', value => {
    expect(() => resolveWalletApiOrigin(value)).toThrow('Untrusted Wallet API origin')
  })
})
