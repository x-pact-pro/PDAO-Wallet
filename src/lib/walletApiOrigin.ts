export const AWS_WALLET_API_ORIGIN = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com'
export const GCP_WALLET_API_ORIGIN = 'https://unified-pdao-gateway-a5j8coow.uc.gateway.dev'

const trustedWalletApiOrigins = new Set([AWS_WALLET_API_ORIGIN, GCP_WALLET_API_ORIGIN])

/**
 * Select only a reviewed, origin-only Wallet API endpoint. Exact matching is
 * deliberate: paths, trailing slashes, credentials, lookalike hosts and
 * non-HTTPS schemes must fail before a token or signed request is created.
 */
export function resolveWalletApiOrigin(value: unknown = globalThis.window?.PDAO_CONFIG?.walletApi?.origin) {
  const candidate = value === undefined ? AWS_WALLET_API_ORIGIN : value
  if (typeof candidate !== 'string' || !trustedWalletApiOrigins.has(candidate)) {
    throw new Error('Untrusted Wallet API origin')
  }
  return candidate
}

export const WALLET_API_ORIGIN = resolveWalletApiOrigin()
