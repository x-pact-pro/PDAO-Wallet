import { expect, it } from 'vitest'
import { Wallet, toQuantity } from 'ethers'
import {
  checkSignedSwap,
  ETH_SWAP,
  ethereumSwapRpc,
  localSwapTransaction,
  observeEthereumSwap,
  parseSwapSlippage,
  parseSwapUnits,
  prepareEthereumReview,
  quoteEthereumSwap,
  recheckEthereumReview,
  swapAbi,
  swapCall,
  swapTransaction,
  type EthQuote,
  type EthReview,
  type EthRpc,
  type SwapDirection,
} from './ethereumSwap'

const owner = Wallet.createRandom(),
  pool = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640',
  hash = '0x' + '11'.repeat(32),
  blockHash = '0x' + '22'.repeat(32)
function quote(direction: SwapDirection): EthQuote {
  return {
    direction,
    owner: owner.address,
    fee: 500,
    pool,
    amount: direction === 'ETH to USDC' ? '1000000000000000' : '1000000',
    quoted: direction === 'ETH to USDC' ? '2000000' : '500000000000000',
    minimum: direction === 'ETH to USDC' ? '2000000' : '500000000000000',
    bps: 0,
    block: '0x50',
    deadline: Math.floor(Date.now() / 1000) + 180,
  }
}
function rpcFor(q: EthQuote, allowed = 0n, overrides: Record<string, unknown> = {}): EthRpc {
  return async (method, params) => {
    if (method in overrides) return overrides[method]
    if (method === 'eth_call') {
      const tx = params[0] as { data: string }
      const args = swapAbi.parseTransaction({ data: tx.data })!
      if (args.name === 'allowance') return swapAbi.encodeFunctionResult('allowance', [allowed])
      if (args.name === 'balanceOf') return swapAbi.encodeFunctionResult('balanceOf', [10000000000n])
      if (args.name === 'approve') return swapAbi.encodeFunctionResult('approve', [true])
      if (args.name === 'multicall')
        return swapAbi.encodeFunctionResult('multicall', [
          [swapAbi.encodeFunctionResult('exactInputSingle', [BigInt(q.quoted)]), '0x'],
        ])
    }
    const defaults: Record<string, unknown> = {
      eth_chainId: '0x1',
      eth_estimateGas: '0x186a0',
      eth_gasPrice: '0x2',
      eth_getTransactionCount: '0x3',
      eth_getBalance: '0xde0b6b3a7640000',
    }
    if (!(method in defaults)) throw Error(method)
    return defaults[method]
  }
}
it('parses base units exactly, defaults to zero slippage via review, and rejects imprecise or unsafe inputs', () => {
  expect(parseSwapUnits('0.000001', 6)).toBe(1n)
  expect(parseSwapSlippage('0.05')).toBe(5)
  for (const input of ['0', '-1', '1e9', '1.0000001', '1 '.trimEnd() + 'x'])
    expect(() => parseSwapUnits(input, 6)).toThrow()
  for (const tolerance of ['', '100', '-0.01', '0.123']) expect(() => parseSwapSlippage(tolerance)).toThrow()
  expect(() => swapCall({ ...quote('ETH to USDC'), minimum: '1' }, 'swap')).toThrow()
})
it('pins chain and contract bytecode before quoting or signing', async () => {
  await expect(
    quoteEthereumSwap(rpcFor(quote('ETH to USDC'), 0n, { eth_chainId: '0xa' }), owner.address, 'ETH to USDC', '1', '0'),
  ).rejects.toThrow(/Mainnet/)
  await expect(
    quoteEthereumSwap(
      rpcFor(quote('ETH to USDC'), 0n, {
        eth_getBlockByNumber: { number: '0x50', timestamp: toQuantity(Math.floor(Date.now() / 1000)) },
        eth_getCode: '0x00',
      }),
      owner.address,
      'ETH to USDC',
      '1',
      '0',
    ),
  ).rejects.toThrow(/contract code/)
})
it.each(['ETH to USDC', 'USDC to ETH'] as const)(
  'limits %s calls to reviewed router, payer, exact input, recipient, minimum and deadline',
  async (direction) => {
    const q = quote(direction),
      buy = direction === 'ETH to USDC'
    const r = await prepareEthereumReview(rpcFor(q, BigInt(q.amount)), q)
    const tx = swapTransaction(r),
      [deadline, calls] = swapAbi.decodeFunctionData('multicall', tx.data)
    expect(r.action).toBe('swap')
    expect(tx.to).toBe(ETH_SWAP.router)
    expect(tx.value).toBe(toQuantity(buy ? BigInt(q.amount) : 0n))
    expect(deadline).toBe(BigInt(q.deadline))
    expect(calls.length).toBe(2)
    const args = swapAbi.decodeFunctionData('exactInputSingle', calls[0])[0]
    expect(Array.from(args)).toEqual([
      buy ? ETH_SWAP.weth : ETH_SWAP.usdc,
      buy ? ETH_SWAP.usdc : ETH_SWAP.weth,
      500n,
      buy ? owner.address : ETH_SWAP.router,
      BigInt(q.amount),
      BigInt(q.minimum),
      0n,
    ])
    if (buy) expect(calls[1]).toBe(swapAbi.encodeFunctionData('refundETH'))
    else
      expect(Array.from(swapAbi.decodeFunctionData('unwrapWETH9', calls[1]))).toEqual([
        BigInt(q.minimum),
        owner.address,
      ])
    const request = localSwapTransaction(r),
      signed = await owner.signTransaction(request)
    expect(checkSignedSwap(r, signed)).toMatch(/^0x[0-9a-f]{64}$/)
    expect(() => checkSignedSwap({ ...r, nonce: r.nonce + 1 }, signed)).toThrow(/differs/)
  },
)
it('explicit exact USDC approval does not swap or authorize any other spender, and changed allowance requires a fresh review', async () => {
  const q = quote('USDC to ETH'),
    r = await prepareEthereumReview(rpcFor(q, 2n), q)
  expect(r.action).toBe('approval')
  expect(swapTransaction(r).to).toBe(ETH_SWAP.usdc)
  expect(Array.from(swapAbi.decodeFunctionData('approve', swapTransaction(r).data))).toEqual([
    ETH_SWAP.router,
    BigInt(q.amount),
  ])
  await expect(recheckEthereumReview(rpcFor(q, BigInt(q.amount)), r)).rejects.toThrow(/changed/)
  await expect(prepareEthereumReview(rpcFor(q), { ...q, deadline: Math.floor(Date.now() / 1000) })).rejects.toThrow(
    /expired/,
  )
  await expect(recheckEthereumReview(rpcFor(q, 2n, { eth_gasPrice: '0xffff' }), r)).rejects.toThrow(/gas/)
  await expect(prepareEthereumReview(rpcFor(q, 0n, { eth_getBalance: '0x0' }), q)).rejects.toThrow(/Insufficient ETH/)
})
function receiptRpc(
  r: EthReview,
  options: {
    status?: string
    finalized?: string
    wrongRecipient?: boolean
    omitEconomic?: boolean
    alterData?: boolean
    gas?: string
  } = {},
): EthRpc {
  const q = r.quote,
    buy = q.direction === 'ETH to USDC',
    tx = swapTransaction(r),
    amount = BigInt(q.amount),
    received = BigInt(q.quoted) + 10n
  const log = (address: string, name: string, args: unknown[]) => ({
    address,
    ...swapAbi.encodeEventLog(swapAbi.getEvent(name)!, args),
    transactionHash: hash,
    blockHash,
    removed: false,
  })
  const logs =
    r.action === 'approval'
      ? [log(ETH_SWAP.usdc, 'Approval', [q.owner, ETH_SWAP.router, amount])]
      : [
          log(q.pool, 'Swap', [
            ETH_SWAP.router,
            buy ? q.owner : ETH_SWAP.router,
            buy ? -received : amount,
            buy ? amount : -received,
            1n,
            1n,
            0,
          ]),
          log(ETH_SWAP.usdc, 'Transfer', [buy ? q.pool : q.owner, buy ? q.owner : q.pool, buy ? received : amount]),
          ...(!buy ? [log(ETH_SWAP.weth, 'Withdrawal', [ETH_SWAP.router, received])] : []),
        ]
  return async (method, params) => {
    if (method === 'eth_chainId') return '0x1'
    if (method === 'eth_getTransactionByHash')
      return {
        ...tx,
        hash,
        input: options.alterData ? '0x' : tx.data,
        blockHash,
        blockNumber: '0x50',
        gas: options.gas ?? tx.gas,
      }
    if (method === 'eth_getTransactionReceipt')
      return {
        transactionHash: hash,
        blockNumber: '0x50',
        blockHash,
        from: tx.from,
        to: options.wrongRecipient ? owner.address : tx.to,
        status: options.status ?? '0x1',
        gasUsed: '0x100',
        effectiveGasPrice: '0x2',
        logs: options.omitEconomic ? [] : logs,
      }
    if (method === 'eth_getBlockByNumber')
      return {
        number: params[0] === 'finalized' ? (options.finalized ?? '0x52') : '0x50',
        hash: blockHash,
        transactions: [hash],
      }
    throw Error(method)
  }
}
it.each(['ETH to USDC', 'USDC to ETH'] as const)(
  'verifies original %s pool amounts, token delivery, unwrap and network fee only after finality',
  async (direction) => {
    const q = quote(direction),
      review = await prepareEthereumReview(rpcFor(q, BigInt(q.amount)), q),
      attempt = { review, hash: null }
    const result = await observeEthereumSwap(receiptRpc(review), attempt, hash)
    expect(result).toMatchObject({
      state: 'swapped',
      received: String(BigInt(q.quoted) + 10n),
      spent: q.amount,
      fee: '512',
      hash,
    })
    for (const [opt, state] of [
      [{ status: '0x0' }, 'reverted'],
      [{ finalized: '0x4f' }, 'included'],
      [{ omitEconomic: true }, 'unverified'],
      [{ gas: '0xfffffff' }, 'unverified'],
    ] as const) {
      const observed = await observeEthereumSwap(receiptRpc(review, opt), attempt, hash)
      expect(observed.state).toBe(state)
      expect(observed.received).toBeUndefined()
    }
    await expect(observeEthereumSwap(receiptRpc(review, { alterData: true }), attempt, hash)).rejects.toThrow(
      /original/,
    )
    await expect(observeEthereumSwap(receiptRpc(review, { wrongRecipient: true }), attempt, hash)).rejects.toThrow(
      /disagree/,
    )
    await expect(
      observeEthereumSwap(receiptRpc(review), { review, hash: '0x' + 'aa'.repeat(32) }, hash),
    ).rejects.toThrow(/original/)
  },
)
it('pending hash-only recovery cannot become an approval, and exact approval receipt cannot become a swap fill', async () => {
  const q = quote('USDC to ETH'),
    review = await prepareEthereumReview(rpcFor(q), q),
    attempt = { review, hash }
  expect(await observeEthereumSwap(rpcFor(q, 0n, { eth_getTransactionByHash: null }), attempt, hash)).toEqual({
    state: 'pending',
    hash,
  })
  await expect(
    observeEthereumSwap(rpcFor(q, 0n, { eth_getTransactionByHash: null }), { review, hash: null }, hash),
  ).rejects.toThrow(/not visible/)
  expect(await observeEthereumSwap(receiptRpc(review), attempt, hash)).toEqual({ state: 'approved', fee: '512', hash })
})
it('unavailable RPC never becomes a read result or triggers a second submission', async () => {
  let calls = 0
  const rpc = ethereumSwapRpc(async () => {
    calls++
    return new Response('{}', { status: 503 })
  })
  await expect(rpc('eth_sendRawTransaction', ['synthetic'])).rejects.toThrow(/503/)
  expect(calls).toBe(1)
})
