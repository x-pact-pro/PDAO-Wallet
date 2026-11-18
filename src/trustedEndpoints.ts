/**
 * Security-sensitive endpoints are compiled into the audited production bundle.
 * Runtime globals may display configuration, but may not redirect credentials,
 * signed transactions, identity providers or vault backups to arbitrary hosts.
 */
const TRUSTED = Object.freeze({
  api: 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com',
  solana: 'https://solana-rpc.publicnode.com',
  ethereum: 'https://ethereum-rpc.publicnode.com',
  auth0Domain: 'dev-xojmajo443e15z7n.us.auth0.com',
  auth0ClientId: 'AA7B5GNSIJiqYlgnzVbTrMIZcK3VYzbc',
})

function pinned(value: string, expected: string, context: string): string {
  let endpoint: URL
  try { endpoint = new URL(value) } catch { throw new Error(context + ' endpoint has an invalid URL') }
  if (endpoint.protocol !== 'https:' || endpoint.origin !== expected ||
      endpoint.username || endpoint.password || endpoint.pathname !== '/' ||
      endpoint.search || endpoint.hash) {
    throw new Error(context + ' endpoint differs from the reviewed production destination')
  }
  return expected
}

export function pinnedWalletApi(value: string): string {
  return pinned(value, TRUSTED.api, 'PDAO Wallet API')
}
export function pinnedSolanaRpc(value: string): string {
  return pinned(value, TRUSTED.solana, 'Solana Mainnet RPC')
}
export function pinnedEthereumRpc(value: string): string {
  return pinned(value, TRUSTED.ethereum, 'Ethereum Mainnet RPC')
}
export function assertTrustedAuth0(domain: string, clientId: string): void {
  if (domain !== TRUSTED.auth0Domain || clientId !== TRUSTED.auth0ClientId)
    throw new Error('Untrusted Auth0 issuer or SPA client identifier')
}
