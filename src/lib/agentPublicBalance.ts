import { formatUnits } from 'ethers'
import { createAlchemyFirstNativeRpc, createNativeRpc, solanaBalanceValue, type WalletRpcTokenGetter } from './nativeSend'
import { parseWatchedWalletAddress } from './walletConnectionModes'

export type PublicChain = 'solana' | 'evm'
const endpoints = {
  solana: 'https://solana-rpc.publicnode.com',
  evm: 'https://ethereum-rpc.publicnode.com',
} as const
const solanaGenesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const minute = 60_000

export type AgentPublicBalance = Readonly<{
  chain: PublicChain
  rawUnits: bigint
  height: string
  blockTime: number
  observedAt: number
  source: string
}>

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid public RPC response.')
  return value as Record<string, unknown>
}

function quantity(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(value)) throw new Error('Invalid Ethereum quantity.')
  return BigInt(value)
}

function checkFreshness(observation: AgentPublicBalance, now: number) {
  // Ethereum finalized blocks normally trail the head by two epochs.
  const maxBlockAge = (observation.chain === 'evm' ? 30 : 5) * minute
  const age = now - observation.blockTime
  const elapsed = now - observation.observedAt
  if (!Number.isSafeInteger(observation.blockTime) || age < -minute || age > maxBlockAge
    || elapsed < 0 || elapsed > 5 * minute) throw new Error('This observation is stale. Read the public balance again.')
}

export function publicBalanceFact(observation: AgentPublicBalance) {
  const solana = observation.chain === 'solana'
  const amount = formatUnits(observation.rawUnits, solana ? 9 : 18)
  const unit = solana ? (observation.rawUnits === 1n ? 'lamport' : 'lamports') : 'wei'
  return `${solana ? 'Solana' : 'Ethereum'} mainnet native balance at finalized ${solana ? 'slot' : 'block'} ${observation.height}: ${amount} ${solana ? 'SOL' : 'ETH'} (${observation.rawUnits} ${unit}).`
}

const balanceTopics = {
  snapshot: 'This balance was recorded at the displayed point in the chain. A later read can show a different balance.',
  tokens: 'This read covers the native asset. You would need separate reads to see any token holdings.',
  ownership: 'A public balance alone cannot tell you who controls the account or who can spend from it.',
  activity: 'The balance alone cannot tell you how it got there. You would need transaction history to understand changes.',
} as const
type BalanceTopic = keyof typeof balanceTopics

export function publicBalanceAnalysisPrompt(observation: AgentPublicBalance, now = Date.now()) {
  checkFreshness(observation, now)
  return `${publicBalanceFact(observation)} Select one or two useful explanation topics from ${Object.keys(balanceTopics).join(', ')}. Reply only with a JSON array of those topic names.`
}

export function explainPublicBalance(observation: AgentPublicBalance, modelAnswer: unknown) {
  // The model may choose which context to show. Only the RPC observation can supply amounts.
  let topics: BalanceTopic[] = ['tokens', 'activity']
  let label = 'Wallet explanation'
  if (typeof modelAnswer === 'string' && modelAnswer.length <= 128) {
    try {
      const choice: unknown = JSON.parse(modelAnswer)
      if (Array.isArray(choice) && choice.length >= 1 && choice.length <= 2
        && choice.every((topic): topic is BalanceTopic => typeof topic === 'string' && Object.hasOwn(balanceTopics, topic))
        && new Set(choice).size === choice.length) {
        topics = choice
        label = 'PDAO Agent · selected context'
      }
    } catch { /* Free-form replies use the wallet explanation. */ }
  }
  const detail = observation.rawUnits === 1n ? 'This is the smallest nonzero amount of this native asset.'
    : observation.rawUnits === 0n ? 'The network reported no native balance at that point.' : ''
  return { label, content: [detail, ...topics.map(topic => balanceTopics[topic])].filter(Boolean).join(' ') }
}

export async function readAgentPublicBalance(chain: PublicChain, input: string, signal: AbortSignal,
  request: typeof fetch = fetch, clock = Date.now, getToken?: WalletRpcTokenGetter): Promise<AgentPublicBalance> {
  if (chain !== 'solana' && chain !== 'evm') throw new Error('Select Solana or Ethereum mainnet.')
  const address = parseWatchedWalletAddress(chain, input)
  signal.throwIfAborted()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  const fetchNode: typeof fetch = (url, init) => request(url, {
    ...init, signal: deadline, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
  })
  const rpc = getToken
    ? createAlchemyFirstNativeRpc(getToken, fetchNode)
    : createNativeRpc({ solana: [endpoints.solana], evm: [endpoints.evm] }, fetchNode)
  let rawUnits: bigint, height: string, blockTime: number
  try {
    if (chain === 'solana') {
      await rpc.read(chain, 'getGenesisHash', [], value => {
        if (value !== solanaGenesis) throw new Error('Unexpected Solana cluster.')
      })
      const balance = await rpc.read(chain, 'getBalance', [address, { commitment: 'finalized' }], result => ({
        lamports: solanaBalanceValue(result), slot: Number(record(record(result).context).slot),
      }))
      const seconds = await rpc.read(chain, 'getBlockTime', [balance.slot], value => {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error('Missing slot time.')
        return value
      })
      rawUnits = balance.lamports
      height = String(balance.slot)
      blockTime = seconds * 1000
    } else {
      // createNativeRpc checks eth_chainId on this same node before each read.
      const block = await rpc.read(chain, 'eth_getBlockByNumber', ['finalized', false], result => {
        const b = record(result)
        if (typeof b.hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(b.hash)) throw new Error('Missing block hash.')
        return { hash: b.hash, number: quantity(b.number), seconds: quantity(b.timestamp) }
      })
      rawUnits = await rpc.read(chain, 'eth_getBalance', [address, { blockHash: block.hash, requireCanonical: true }], quantity)
      height = String(block.number)
      blockTime = Number(block.seconds) * 1000
    }
  } catch {
    signal.throwIfAborted()
    throw new Error('Could not verify a finalized balance on this network. Try again.')
  }
  deadline.throwIfAborted()
  const observedAt = clock()
  const result = { chain, rawUnits, height, blockTime, observedAt,
    source: getToken ? 'Alchemy-first Wallet API' : new URL(endpoints[chain]).hostname }
  checkFreshness(result, observedAt)
  return result
}
