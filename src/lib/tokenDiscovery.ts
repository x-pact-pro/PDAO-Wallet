import { AbiCoder, decodeBytes32String } from 'ethers'
import { PublicKey } from '@solana/web3.js'
import type { ContractPrice } from './contractPrices'
import type { BillingTokenOptions } from './assistantBilling'
import { CLASSIC_TOKEN_PROGRAM, SOL_MINT } from './jupiterOrder'
import { createJupiterTradeRpc } from './jupiterTradeRpc'
import { parseLaunchTokenInput } from './launchTokenInput'
import { createAlchemyFirstNativeRpc, createNativeRpc, type NativeRpc } from './nativeSend'
import { parseWatchedWalletAddress } from './walletConnectionModes'

export type DiscoveryNetwork = 'solana' | 'ethereum'
export type TokenIdentity = {
  network: DiscoveryNetwork
  address: string
  kind: 'SPL Token' | 'Token-2022' | 'Ethereum token contract'
  height: string
  rawSupply: string
  decimals?: number
  name?: string
  symbol?: string
}

const token2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const SOLANA_MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const contractAbi = AbiCoder.defaultAbiCoder()
type GetToken = (options: BillingTokenOptions) => Promise<string | undefined>

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function displayText(value: unknown) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim().slice(0, 80) || undefined : undefined
}

function uint256(value: unknown) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/i.test(value)) throw new Error('Invalid contract response.')
  return BigInt(value)
}

function contractText(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048 || !/^0x(?:[0-9a-f]{64})+$/i.test(value)) return undefined
  const text = value.length === 66 ? decodeBytes32String(value) : contractAbi.decode(['string'], value)[0]
  return displayText(text)
}

export function decimalSupply(raw: string, decimals: number) {
  if (decimals === 0) return raw
  const padded = raw.padStart(decimals + 1, '0')
  const fraction = padded.slice(-decimals).replace(/0+$/, '')
  return `${padded.slice(0, -decimals)}${fraction ? `.${fraction}` : ''}`
}

function solanaMint(address: string, result: unknown): TokenIdentity {
  const response = record(result)
  if (response.value === null) throw new Error('No account exists at this address on Solana Mainnet.')
  const slotValue = record(response.context).slot
  const slot = typeof slotValue === 'bigint' && slotValue <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(slotValue) : slotValue
  const account = record(response.value), data = record(account.data)
  const parsed = record(data.parsed), info = record(parsed.info)
  const classic = account.owner === CLASSIC_TOKEN_PROGRAM && data.program === 'spl-token' &&
    (data.space === 82 || data.space === 82n)
  const extended = account.owner === token2022 && data.program === 'spl-token-2022'
  if ((!classic && !extended) || account.executable !== false || parsed.type !== 'mint' || info.isInitialized !== true) {
    throw new Error('This account is not an initialized Solana token mint.')
  }
  if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot <= 0 ||
      typeof info.decimals !== 'number' || !Number.isInteger(info.decimals) || info.decimals < 0 || info.decimals > 255 ||
      typeof info.supply !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(info.supply) || BigInt(info.supply) >= 2n ** 64n) {
    throw new Error('The Solana RPC returned incomplete mint data.')
  }
  const metadata = extended && Array.isArray(info.extensions)
    ? info.extensions.map(record).find(extension => extension.extension === 'tokenMetadata' && record(extension.state).mint === address)
    : undefined
  const state = record(metadata?.state)
  return { network: 'solana', address, kind: classic ? 'SPL Token' : 'Token-2022',
    height: String(slot), rawSupply: info.supply, decimals: info.decimals, name: displayText(state.name), symbol: displayText(state.symbol) }
}

async function ethereumToken(rpc: Pick<NativeRpc, 'read'>, address: string): Promise<TokenIdentity> {
  const block = await rpc.read('evm', 'eth_getBlockByNumber', ['finalized', false], value => {
    const { number, hash } = record(value)
    if (typeof number !== 'string' || !/^0x[1-9a-f][0-9a-f]{0,15}$/i.test(number) ||
        typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(hash)) throw new Error('Invalid finalized Ethereum block.')
    return { height: BigInt(number).toString(), ref: { blockHash: hash, requireCanonical: true } }
  })
  const hasCode = await rpc.read('evm', 'eth_getCode', [address, block.ref], code => {
    if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(code)) throw new Error('Invalid Ethereum contract code response.')
    return code !== '0x'
  })
  if (!hasCode) throw new Error('No contract exists at this address on Ethereum Mainnet.')
  const call = <T>(data: string, decode: (result: unknown) => T) =>
    rpc.read('evm', 'eth_call', [{ to: address, data }, block.ref], decode)
  // ERC-20 supply and allowance are required reads. The contract itself is used for
  // both allowance arguments. decimals(), name() and symbol() are optional.
  const addressWord = address.slice(2).toLowerCase().padStart(64, '0')
  const [supply, , decimals, name, symbol] = await Promise.all([
    call('0x18160ddd', uint256),
    call(`0xdd62ed3e${addressWord}${addressWord}`, uint256),
    call('0x313ce567', uint256).then(word => word <= 255n ? Number(word) : undefined).catch(() => undefined),
    call('0x06fdde03', contractText).catch(() => undefined),
    call('0x95d89b41', contractText).catch(() => undefined),
  ])
  return { network: 'ethereum', address, kind: 'Ethereum token contract', height: block.height,
    rawSupply: supply.toString(), decimals, name, symbol }
}

export async function readTokenIdentity(network: DiscoveryNetwork, input: string, signal: AbortSignal,
  request: typeof fetch = fetch, getToken?: GetToken): Promise<TokenIdentity> {
  const address = network === 'solana' ? parseLaunchTokenInput(input)?.mint : parseWatchedWalletAddress('evm', input)
  if (!address) throw new Error('Enter a Solana mint address or a supported Solana token link.')
  const requestNode: typeof fetch = (url, init) => {
    signal.throwIfAborted()
    return request(url, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
      credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' })
  }
  const rpc = getToken ? createAlchemyFirstNativeRpc(getToken, requestNode) : createNativeRpc({
    solana: ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'],
    evm: [window.PDAO_CONFIG.publicRpc.ethereumRpc, 'https://ethereum-rpc.publicnode.com'],
  }, requestNode)
  if (network === 'solana') {
    if (getToken) {
      const connection = createJupiterTradeRpc(getToken).connection(signal, 'finalized')
      const genesis = await connection.getGenesisHash()
      signal.throwIfAborted()
      if (genesis !== SOLANA_MAINNET_GENESIS) throw new Error('The Wallet API did not connect to Solana Mainnet.')
      const account = await connection.getParsedAccountInfo(new PublicKey(address), 'finalized')
      signal.throwIfAborted()
      return solanaMint(address, {
        context: account.context,
        value: account.value ? { ...account.value, owner: account.value.owner.toBase58() } : null,
      })
    }
    // Each node checks its genesis hash before reading the mint from that same node.
    const account = await rpc.read('solana', 'getAccountInfo', [address, { commitment: 'finalized', encoding: 'jsonParsed' }], value => value, false, true)
    return solanaMint(address, account)
  }
  try {
    return await ethereumToken(rpc, address)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Error && error.message.startsWith('No contract exists')) throw error
    throw new Error('Could not verify the token contract on Ethereum Mainnet. Check the address or try again.')
  }
}

export function canOpenTokenSwap(token: TokenIdentity) {
  return token.network === 'solana' && token.kind === 'SPL Token' && token.address !== SOL_MINT
}

export function discoveryArtwork(token: TokenIdentity, quote?: ContractPrice | null) {
  const address = token.network === 'ethereum' ? token.address.toLowerCase() : token.address
  if (quote?.network !== token.network || quote.address !== address || token.decimals === undefined || quote.decimals !== token.decimals) return
  return quote.metadata
}
