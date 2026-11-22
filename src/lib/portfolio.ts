import { createNativeRpc, solanaBalanceValue } from './nativeSend'

export type PortfolioNetwork = 'solana-mainnet' | 'ethereum-mainnet'
export type PortfolioBalance = {
  network: PortfolioNetwork
  symbol: 'SOL' | 'ETH'
  amount: string | null
  addresses: number
  checked: number
  observedAt: string
  error?: string
}

export type SolanaTokenBalance = {
  mint: string
  amount: string
  decimals: number
  accounts: number
  owners: number
}

type ParsedTokenAccount = { account?: { data?: { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string; decimals?: number } } } } } }
type ParsedTokenAccountsResponse = { value: ParsedTokenAccount[] }

export function portfolioValueLabel(networks: { solana: readonly string[]; ethereum: readonly string[] }, partial: boolean) {
  if (networks.ethereum.length) return networks.solana.length ? 'SOL and ETH value' : 'Native ETH value'
  return partial ? 'Known portfolio value' : 'Portfolio value'
}

const SOLANA_TOKEN_PROGRAMS = [
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
] as const

const alchemySolanaRpc = window.PDAO_CONFIG.alchemy.ethereumRpc.replace(
  'eth-mainnet.g.alchemy.com',
  'solana-mainnet.g.alchemy.com',
)

const RPCS: Record<PortfolioNetwork, readonly string[]> = {
  'solana-mainnet': [alchemySolanaRpc, 'https://api.mainnet.solana.com', 'https://solana-rpc.publicnode.com'],
  'ethereum-mainnet': [window.PDAO_CONFIG.alchemy.ethereumRpc, 'https://cloudflare-eth.com', 'https://ethereum-rpc.publicnode.com'],
}

const networkRpc = createNativeRpc({ solana: RPCS['solana-mainnet'], evm: RPCS['ethereum-mainnet'] }, (url, options) => fetch(url, options))

function units(raw: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals)
  const whole = raw / scale
  const fraction = (raw % scale).toString().padStart(decimals, '0').replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole.toString()
}

async function readNetwork(network: PortfolioNetwork, addressesInput: string[]): Promise<PortfolioBalance | null> {
  const addresses = [...new Set(addressesInput.filter(Boolean).map(address => network === 'ethereum-mainnet' ? address.toLowerCase() : address))]
  if (!addresses.length) return null
  const results = await Promise.allSettled(addresses.map(async address => {
    if (network === 'solana-mainnet') {
      return networkRpc.read('solana', 'getBalance', [address, { commitment: 'confirmed' }], solanaBalanceValue)
    }
    return networkRpc.read('evm', 'eth_getBalance', [address, 'latest'], result => {
      if (typeof result !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(result)) throw new Error('Invalid wei balance.')
      return BigInt(result)
    })
  }))
  const successful = results.filter((result): result is PromiseFulfilledResult<bigint> => result.status === 'fulfilled')
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  const rawTotal = successful.reduce((sum, result) => sum + result.value, 0n)
  const message = failures[0]?.reason instanceof Error ? failures[0].reason.message : 'A network request failed.'
  return {
    network,
    symbol: network === 'solana-mainnet' ? 'SOL' : 'ETH',
    amount: successful.length ? units(rawTotal, network === 'solana-mainnet' ? 9 : 18) : null,
    addresses: addresses.length,
    checked: successful.length,
    observedAt: new Date().toISOString(),
    ...(failures.length ? { error: successful.length ? `${failures.length} of ${addresses.length} addresses could not be read.` : message } : {}),
  }
}

export async function readPortfolioBalances(input: { solana: string[]; ethereum: string[] }): Promise<PortfolioBalance[]> {
  const results = await Promise.all([
    readNetwork('solana-mainnet', input.solana),
    readNetwork('ethereum-mainnet', input.ethereum),
  ])
  return results.filter((result): result is PortfolioBalance => result !== null)
}

export async function readSolanaTokenBalances(addressesInput: string[]): Promise<{ tokens: SolanaTokenBalance[]; addresses: number; checked: number; failed: number; successfulReads: number }> {
  const addresses = [...new Set(addressesInput.filter(Boolean))]
  const totals = new Map<string, { raw: bigint; decimals: number; accounts: number; owners: Set<string> }>()
  const failures: string[] = []
  let successfulReads = 0
  await Promise.all(addresses.map(async address => {
    const results = await Promise.allSettled(SOLANA_TOKEN_PROGRAMS.map(programId => networkRpc.read(
      'solana', 'getTokenAccountsByOwner', [address, { programId }, { commitment: 'confirmed', encoding: 'jsonParsed' }],
      response => {
        const value = (response as ParsedTokenAccountsResponse | null)?.value
        if (!Array.isArray(value)) throw new Error('Invalid SPL token-account response.')
        return value
      },
    )))
    let received = 0
    let incomplete = false
    for (const result of results) {
      if (result.status === 'rejected') continue
      received += 1
      for (const entry of result.value) {
        const info = entry?.account?.data?.parsed?.info
        const mint = info?.mint
        const rawText = info?.tokenAmount?.amount
        const decimals = info?.tokenAmount?.decimals
        if (typeof mint !== 'string' || !mint || typeof rawText !== 'string' || !/^\d{1,20}$/.test(rawText) || BigInt(rawText) > (1n << 64n) - 1n
          || typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) { incomplete = true; continue }
        const current = totals.get(mint) ?? { raw: 0n, decimals, accounts: 0, owners: new Set<string>() }
        if (current.decimals !== decimals) { incomplete = true; continue }
        current.raw += BigInt(rawText)
        current.accounts += 1
        current.owners.add(address)
        totals.set(mint, current)
      }
    }
    successfulReads += received
    if (incomplete || received < SOLANA_TOKEN_PROGRAMS.length) failures.push(address)
  }))
  return { tokens: [...totals.entries()]
    .filter(([, value]) => value.raw > 0n)
    .map(([mint, value]) => ({ mint, amount: units(value.raw, value.decimals), decimals: value.decimals, accounts: value.accounts, owners: value.owners.size }))
    .sort((a, b) => a.mint.localeCompare(b.mint)), addresses: addresses.length, checked: addresses.length - failures.length, failed: failures.length, successfulReads }
}
