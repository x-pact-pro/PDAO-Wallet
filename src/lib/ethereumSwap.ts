import {
  getAddress,
  Interface,
  isHexString,
  keccak256,
  parseUnits,
  toQuantity,
  Transaction,
  type TransactionRequest,
} from 'ethers'

// Uniswap Ethereum deployment, @uniswap/swap-router-contracts 1.1.0. USDC is Circle's native Ethereum contract.
export const ETH_SWAP = {
  router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
  quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
  factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
  usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
} as const
const codeHashes = {
  router: '0x6ec798e80f3a19de650826338677604e54d6664f44a33b53a20b22b1939f402e',
  quoter: '0x06148f47d0f41a68d3bc970030a7150e5d608cfbc28d372440a2e41ce543d92b',
}
export const swapAbi = new Interface([
  'function getPool(address,address,uint24) view returns(address)',
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns(uint256,uint160,uint32,uint256)',
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns(uint256)',
  'function multicall(uint256 deadline,bytes[] calls) payable returns(bytes[])',
  'function unwrapWETH9(uint256 amountMinimum,address recipient) payable',
  'function refundETH() payable',
  'function approve(address,uint256) returns(bool)',
  'function allowance(address,address) view returns(uint256)',
  'function balanceOf(address) view returns(uint256)',
  'event Swap(address indexed sender,address indexed recipient,int256 amount0,int256 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
  'event Approval(address indexed owner,address indexed spender,uint256 value)',
  'event Withdrawal(address indexed src,uint256 wad)',
])
export type SwapDirection = 'ETH to USDC' | 'USDC to ETH'
export type EthRpc = (method: string, params: unknown[]) => Promise<unknown>
export type EthQuote = {
  owner: string
  direction: SwapDirection
  fee: number
  pool: string
  amount: string
  quoted: string
  minimum: string
  bps: number
  block: string
  deadline: number
}
export type EthReview = {
  quote: EthQuote
  action: 'approval' | 'swap'
  allowance: string
  nonce: number
  gas: string
  gasPrice: string
}
export type EthAttempt = { review: EthReview; hash: string | null }
const tiers = [100, 500, 3000, 10000]
const emptyAddress = '0x0000000000000000000000000000000000000000'
const cap = (1n << 255n) - 1n
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Ethereum returned an invalid response.')
  return value as Record<string, unknown>
}
function quantity(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f]\w*)$/i.test(value) || !isHexString(value) || value.length > 66)
    throw Error('Invalid Ethereum quantity.')
  return BigInt(value)
}
function bytes(value: unknown): string {
  if (typeof value !== 'string' || !isHexString(value, true)) throw Error('Invalid Ethereum call data.')
  return value
}
export function swapHash(value: unknown): string {
  if (typeof value !== 'string' || !isHexString(value, 32)) throw Error('Enter the original Ethereum transaction hash.')
  return value.toLowerCase()
}
const addressEqual = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()
export function parseSwapUnits(value: string, decimals: number): bigint {
  if (value.length > 85 || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) || (value.split('.')[1]?.length ?? 0) > decimals)
    throw Error(`Enter a positive amount with at most ${decimals} decimal places.`)
  const amount = parseUnits(value, decimals)
  if (amount <= 0n || amount > cap) throw Error('Amount is outside the supported range.')
  return amount
}
export function parseSwapSlippage(text: string): number {
  if (!/^(?:0|[1-9]\d?)(?:\.\d{1,2})?$/.test(text))
    throw Error('Enter slippage from 0% to below 100%, with up to two decimal places.')
  return Number(parseUnits(text, 2))
}
export function ethereumSwapRpc(request = fetch): EthRpc {
  return async (method, params) => {
    const response = await request('https://ethereum-rpc.publicnode.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) throw Error(`Ethereum RPC returned HTTP ${response.status}.`)
    const body = object(await response.json())
    if (body.id !== 1 || body.jsonrpc !== '2.0' || body.error || !Object.hasOwn(body, 'result'))
      throw Error(`Ethereum RPC could not complete ${method}.`)
    return body.result
  }
}
async function mainnet(rpc: EthRpc) {
  if (quantity(await rpc('eth_chainId', [])) !== 1n) throw Error('Ethereum Mainnet is required.')
}
async function contractRead(rpc: EthRpc, to: string, fn: string, args: unknown[], block: string) {
  const result = await rpc('eth_call', [{ to, data: swapAbi.encodeFunctionData(fn, args) }, block])
  return swapAbi.decodeFunctionResult(fn, bytes(result))[0]
}
function pair(direction: SwapDirection) {
  if (direction === 'ETH to USDC') return [ETH_SWAP.weth, ETH_SWAP.usdc]
  if (direction === 'USDC to ETH') return [ETH_SWAP.usdc, ETH_SWAP.weth]
  throw Error('Unsupported Ethereum pair.')
}
export async function quoteEthereumSwap(
  rpc: EthRpc,
  address: string,
  direction: SwapDirection,
  input: string,
  tolerance: string,
): Promise<EthQuote> {
  const owner = getAddress(address),
    amount = parseSwapUnits(input, direction === 'ETH to USDC' ? 18 : 6),
    bps = parseSwapSlippage(tolerance)
  const [tokenIn, tokenOut] = pair(direction)
  await mainnet(rpc)
  const head = object(await rpc('eth_getBlockByNumber', ['latest', false])),
    block = toQuantity(quantity(head.number)),
    timestamp = Number(quantity(head.timestamp))
  if (!Number.isSafeInteger(timestamp) || Math.abs(timestamp - Math.floor(Date.now() / 1000)) > 120)
    throw Error('Ethereum returned a stale block. Refresh the quote.')
  await Promise.all(
    (['router', 'quoter'] as const).map(async (key) => {
      if (keccak256(bytes(await rpc('eth_getCode', [ETH_SWAP[key], block]))) !== codeHashes[key])
        throw Error('Ethereum contract code differs from the verified deployment.')
    }),
  )
  const routes = await Promise.allSettled(
    tiers.map(async (fee) => {
      const pool = getAddress(await contractRead(rpc, ETH_SWAP.factory, 'getPool', [tokenIn, tokenOut, fee], block))
      if (pool === emptyAddress) throw Error('Pool does not exist.')
      const quoted: bigint = await contractRead(
        rpc,
        ETH_SWAP.quoter,
        'quoteExactInputSingle',
        [[tokenIn, tokenOut, amount, fee, 0]],
        block,
      )
      if (quoted <= 0n) throw Error('Pool returned zero output.')
      return { pool, fee, quoted }
    }),
  )
  const usable = routes
    .flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
    .sort((a, b) => (a.quoted === b.quoted ? a.fee - b.fee : a.quoted > b.quoted ? -1 : 1))
  if (!usable.length) throw Error('No usable ETH/USDC pool quote returned. Check the network and amount.')
  const { pool, fee, quoted } = usable[0]
  return {
    owner,
    direction,
    pool,
    fee,
    amount: String(amount),
    quoted: String(quoted),
    minimum: String((quoted * BigInt(10000 - bps) + 9999n) / 10000n),
    bps,
    block,
    deadline: timestamp + 180,
  }
}
export function swapCall(quote: EthQuote, action: EthReview['action']) {
  const [input, output] = pair(quote.direction),
    buy = quote.direction === 'ETH to USDC'
  const owner = getAddress(quote.owner),
    amount = BigInt(quote.amount),
    minimum = BigInt(quote.minimum),
    expected = BigInt(quote.quoted)
  if (
    owner === emptyAddress ||
    amount <= 0n ||
    amount > cap ||
    expected <= 0n ||
    !tiers.includes(quote.fee) ||
    !Number.isSafeInteger(quote.deadline) ||
    !Number.isInteger(quote.bps) ||
    quote.bps < 0 ||
    quote.bps >= 10000 ||
    minimum !== (expected * BigInt(10000 - quote.bps) + 9999n) / 10000n
  )
    throw Error('Invalid reviewed swap terms.')
  if (action === 'approval') {
    if (buy) throw Error('Native ETH requires no token approval.')
    return {
      from: owner,
      to: ETH_SWAP.usdc,
      value: '0x0',
      data: swapAbi.encodeFunctionData('approve', [ETH_SWAP.router, amount]),
    }
  }
  if (action !== 'swap') throw Error('Unknown Ethereum action.')
  const calls = [
    swapAbi.encodeFunctionData('exactInputSingle', [
      [input, output, quote.fee, buy ? owner : ETH_SWAP.router, amount, minimum, 0],
    ]),
    buy ? swapAbi.encodeFunctionData('refundETH') : swapAbi.encodeFunctionData('unwrapWETH9', [minimum, owner]),
  ]
  return {
    from: owner,
    to: ETH_SWAP.router,
    value: toQuantity(buy ? amount : 0n),
    data: swapAbi.encodeFunctionData('multicall', [quote.deadline, calls]),
  }
}
async function allowance(rpc: EthRpc, q: EthQuote): Promise<bigint> {
  return q.direction === 'ETH to USDC'
    ? 0n
    : contractRead(rpc, ETH_SWAP.usdc, 'allowance', [q.owner, ETH_SWAP.router], 'pending')
}
function fresh(q: EthQuote) {
  const now = Math.floor(Date.now() / 1000)
  if (q.deadline <= now + 10 || q.deadline > now + 300) throw Error('This quote has expired. Request a new review.')
}
async function simulate(rpc: EthRpc, q: EthQuote, action: EthReview['action']) {
  const tx = swapCall(q, action),
    result = bytes(await rpc('eth_call', [tx, 'pending']))
  if (action === 'approval') {
    if (swapAbi.decodeFunctionResult('approve', result)[0] !== true) throw Error('USDC rejected the exact approval.')
  } else {
    const calls = swapAbi.decodeFunctionResult('multicall', result)[0]
    if (
      calls.length !== 2 ||
      calls[1] !== '0x' ||
      swapAbi.decodeFunctionResult('exactInputSingle', calls[0])[0] < BigInt(q.minimum)
    )
      throw Error('Simulation did not meet the reviewed minimum received.')
  }
  return tx
}
export async function prepareEthereumReview(rpc: EthRpc, q: EthQuote): Promise<EthReview> {
  fresh(q)
  await mainnet(rpc)
  const allowed = await allowance(rpc, q),
    action = q.direction === 'USDC to ETH' && allowed < BigInt(q.amount) ? 'approval' : 'swap'
  if (
    q.direction === 'USDC to ETH' &&
    (await contractRead(rpc, ETH_SWAP.usdc, 'balanceOf', [q.owner], 'pending')) < BigInt(q.amount)
  )
    throw Error('Insufficient USDC balance.')
  const tx = await simulate(rpc, q, action)
  const [estimate, price, count, eth] = await Promise.all([
    rpc('eth_estimateGas', [tx]),
    rpc('eth_gasPrice', []),
    rpc('eth_getTransactionCount', [q.owner, 'pending']),
    rpc('eth_getBalance', [q.owner, 'pending']),
  ])
  const gas = (quantity(estimate) * 120n + 99n) / 100n,
    gasPrice = quantity(price),
    nonce = Number(quantity(count))
  if (gas <= 0n || gasPrice <= 0n || !Number.isSafeInteger(nonce)) throw Error('Invalid Ethereum gas or nonce.')
  if (quantity(eth) < BigInt(tx.value) + gas * gasPrice)
    throw Error('Insufficient ETH for the reviewed input and network fee ceiling.')
  fresh(q)
  return { quote: q, action, allowance: String(allowed), gas: String(gas), gasPrice: String(gasPrice), nonce }
}
export function swapTransaction(review: EthReview) {
  return {
    ...swapCall(review.quote, review.action),
    chainId: '0x1',
    type: '0x0',
    nonce: toQuantity(review.nonce),
    gas: toQuantity(BigInt(review.gas)),
    gasPrice: toQuantity(BigInt(review.gasPrice)),
  }
}
export function localSwapTransaction(r: EthReview): TransactionRequest {
  const { from, to, data, value, gas, gasPrice } = swapTransaction(r)
  return {
    from,
    to,
    data,
    value,
    gasLimit: BigInt(gas),
    gasPrice: BigInt(gasPrice),
    nonce: r.nonce,
    chainId: 1,
    type: 0,
  }
}
export async function recheckEthereumReview(rpc: EthRpc, r: EthReview) {
  const next = await prepareEthereumReview(rpc, r.quote)
  if (
    next.action !== r.action ||
    next.nonce !== r.nonce ||
    BigInt(next.gas) > BigInt(r.gas) ||
    BigInt(next.gasPrice) > BigInt(r.gasPrice)
  )
    throw Error('Allowance, account nonce or gas requirements changed. Review again.')
  const tx = swapCall(r.quote, r.action)
  if (
    quantity(await rpc('eth_getBalance', [r.quote.owner, 'pending'])) <
    BigInt(tx.value) + BigInt(r.gas) * BigInt(r.gasPrice)
  )
    throw Error('ETH balance no longer covers the reviewed maximum.')
  fresh(r.quote)
}
export function checkSignedSwap(r: EthReview, wire: string): string {
  const t = Transaction.from(wire),
    expected = swapTransaction(r)
  if (
    !t.hash ||
    !addressEqual(t.from, expected.from) ||
    !addressEqual(t.to, expected.to) ||
    t.type !== 0 ||
    t.chainId !== 1n ||
    t.nonce !== r.nonce ||
    t.value !== BigInt(expected.value) ||
    t.data !== expected.data ||
    t.gasLimit !== BigInt(expected.gas) ||
    t.gasPrice !== BigInt(expected.gasPrice)
  )
    throw Error('Signed Ethereum transaction differs from the reviewed terms.')
  return swapHash(t.hash)
}

export type EthOutcome = {
  state: 'pending' | 'included' | 'reverted' | 'approved' | 'swapped' | 'unverified'
  hash: string
  fee?: string
  spent?: string
  received?: string
}
export async function observeEthereumSwap(rpc: EthRpc, attempt: EthAttempt, original: string): Promise<EthOutcome> {
  const hash = swapHash(original),
    r = attempt.review,
    q = r.quote,
    expected = swapTransaction(r)
  if (attempt.hash && hash !== attempt.hash) throw Error('Use the original transaction hash.')
  await mainnet(rpc)
  const raw = await rpc('eth_getTransactionByHash', [hash])
  if (!raw) {
    if (!attempt.hash) throw Error('The original transaction is not visible yet. Check the hash in your wallet.')
    return { state: 'pending', hash }
  }
  const tx = object(raw)
  if (
    swapHash(tx.hash) !== hash ||
    !addressEqual(tx.from, expected.from) ||
    !addressEqual(tx.to, expected.to) ||
    tx.input !== expected.data ||
    quantity(tx.value) !== BigInt(expected.value) ||
    quantity(tx.chainId) !== 1n ||
    quantity(tx.nonce) !== BigInt(r.nonce)
  )
    throw Error('Transaction does not match the original account, nonce and reviewed call.')
  const rawReceipt = await rpc('eth_getTransactionReceipt', [hash])
  if (!rawReceipt) return { state: 'pending', hash }
  const receipt = object(rawReceipt),
    height = quantity(receipt.blockNumber),
    blockHash = swapHash(receipt.blockHash)
  if (
    swapHash(receipt.transactionHash) !== hash ||
    !addressEqual(receipt.from, expected.from) ||
    !addressEqual(receipt.to, expected.to) ||
    tx.blockHash !== blockHash ||
    quantity(tx.blockNumber) !== height
  )
    throw Error('The Ethereum receipt and transaction disagree.')
  const finalized = object(await rpc('eth_getBlockByNumber', ['finalized', false]))
  if (quantity(finalized.number) < height) return { state: 'included', hash }
  const block = object(await rpc('eth_getBlockByNumber', [toQuantity(height), false]))
  if (
    block.hash !== blockHash ||
    quantity(block.number) !== height ||
    !Array.isArray(block.transactions) ||
    !block.transactions.includes(hash)
  )
    throw Error('The original receipt could not be matched to its finalized block.')
  const gas = quantity(receipt.gasUsed),
    price = quantity(receipt.effectiveGasPrice),
    fee = String(gas * price),
    status = quantity(receipt.status)
  if (status === 0n) return { state: 'reverted', hash, fee }
  if (status !== 1n || !Array.isArray(receipt.logs)) throw Error('Invalid Ethereum receipt status or logs.')
  const events = receipt.logs.flatMap((raw: unknown) => {
    const log = object(raw)
    if (log.removed === true || swapHash(log.transactionHash) !== hash || swapHash(log.blockHash) !== blockHash)
      throw Error('Receipt event does not belong to the original transaction.')
    if (![q.pool, ETH_SWAP.usdc, ETH_SWAP.weth].some((addr) => addressEqual(log.address, addr))) return []
    if (!Array.isArray(log.topics) || !log.topics.length) return []
    const event = swapAbi.parseLog({ data: bytes(log.data), topics: log.topics.map((t) => swapHash(t)) })
    return event ? [{ emitter: log.address, event }] : []
  })
  const agreesWithFeeReview = quantity(tx.gas) <= BigInt(r.gas) && gas <= BigInt(r.gas) && price <= BigInt(r.gasPrice)
  const unverified: EthOutcome = { state: 'unverified', hash, fee }
  if (!agreesWithFeeReview) return unverified
  if (r.action === 'approval') {
    const ok = events.some(
      ({ emitter, event }) =>
        addressEqual(emitter, ETH_SWAP.usdc) &&
        event.name === 'Approval' &&
        addressEqual(event.args.owner, q.owner) &&
        addressEqual(event.args.spender, ETH_SWAP.router) &&
        event.args.value === BigInt(q.amount),
    )
    return { state: ok ? 'approved' : 'unverified', hash, fee }
  }
  const buy = q.direction === 'ETH to USDC'
  const swaps = events.filter(
    ({ emitter, event }) =>
      addressEqual(emitter, q.pool) &&
      event.name === 'Swap' &&
      addressEqual(event.args.sender, ETH_SWAP.router) &&
      addressEqual(event.args.recipient, buy ? q.owner : ETH_SWAP.router),
  )
  if (swaps.length !== 1) return unverified
  // USDC sorts before WETH in the factory's canonical pool (token0/token1).
  const args = swaps[0].event.args,
    spent = BigInt(buy ? args.amount1 : args.amount0),
    received = -BigInt(buy ? args.amount0 : args.amount1)
  if (spent <= 0n || spent > BigInt(q.amount) || received < BigInt(q.minimum)) return unverified
  const usdcTransfer = events.some(
    ({ emitter, event }) =>
      addressEqual(emitter, ETH_SWAP.usdc) &&
      event.name === 'Transfer' &&
      addressEqual(event.args.from, buy ? q.pool : q.owner) &&
      addressEqual(event.args.to, buy ? q.owner : q.pool) &&
      event.args.value === (buy ? received : spent),
  )
  const unwrap =
    buy ||
    events.some(
      ({ emitter, event }) =>
        addressEqual(emitter, ETH_SWAP.weth) &&
        event.name === 'Withdrawal' &&
        addressEqual(event.args.src, ETH_SWAP.router) &&
        event.args.wad >= received,
    )
  return usdcTransfer && unwrap
    ? { state: 'swapped', hash, fee, spent: String(spent), received: String(received) }
    : unverified
}
