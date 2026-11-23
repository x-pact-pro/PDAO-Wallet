import { Interface, Transaction, Wallet, getAddress, toQuantity, zeroPadValue } from 'ethers'
import { createNativeRpc } from '../nativeSend'
import codeSnapshot from './cctp-ethereum-code.json'

export const fixtureUsdcAbi = new Interface([
  'function decimals() view returns(uint8)', 'function symbol() view returns(string)', 'function paused() view returns(bool)',
  'function isBlacklisted(address) view returns(bool)', 'function balanceOf(address) view returns(uint256)',
  'function allowance(address,address) view returns(uint256)', 'function approve(address,uint256) returns(bool)',
  'event Approval(address indexed owner,address indexed spender,uint256 value)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
])
export const fixtureMessengerAbi = new Interface([
  'function localMessageTransmitter() view returns(address)', 'function localMinter() view returns(address)',
  'function messageBodyVersion() view returns(uint32)', 'function remoteTokenMessengers(uint32) view returns(bytes32)',
  'function depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)',
  'event DepositForBurn(address indexed burnToken,uint256 amount,address indexed depositor,bytes32 mintRecipient,uint32 destinationDomain,bytes32 destinationTokenMessenger,bytes32 destinationCaller,uint256 maxFee,uint32 indexed minFinalityThreshold,bytes hookData)',
])
export const fixtureMinterAbi = new Interface([
  'function paused() view returns(bool)', 'function localTokenMessenger() view returns(address)',
  'function getLocalToken(uint32,bytes32) view returns(address)',
])
export const fixtureTransmitterAbi = new Interface([
  'function paused() view returns(bool)', 'function localDomain() view returns(uint32)', 'function version() view returns(uint32)',
  'function signatureThreshold() view returns(uint256)', 'function getNumEnabledAttesters() view returns(uint256)',
  'function getEnabledAttester(uint256) view returns(address)', 'function usedNonces(bytes32) view returns(uint256)',
  'function receiveMessage(bytes,bytes) returns(bool)', 'event MessageSent(bytes message)',
  'event MessageReceived(address indexed caller,uint32 sourceDomain,bytes32 indexed nonce,bytes32 sender,uint32 indexed finalityThresholdExecuted,bytes messageBody)',
])
export const fixtureSolanaMessengerWord = '0xa65fc81d0fefa8860cb3b83f089b0224be8a6687b7ae49f594c0b9b4d7e93893'
export const fixtureWallet = new Wallet(`0x${'01'.padStart(64, '0')}`)
export const fixtureAttesters = [new Wallet(`0x${'11'.padStart(64, '0')}`), new Wallet(`0x${'12'.padStart(64, '0')}`)]
  .sort((a, b) => BigInt(a.address) < BigInt(b.address) ? -1 : 1)

export function makeCctpEthereumFixture() {
  const codes = Object.values(codeSnapshot.codes)
  const addressCode = new Map(codes.map(item => [item.address.toLowerCase(), item.code]))
  const implementations = new Map([
    [codeSnapshot.codes.usdc.address.toLowerCase(), codeSnapshot.codes.usdcImplementation.address],
    [codeSnapshot.codes.messenger.address.toLowerCase(), codeSnapshot.codes.messengerImplementation.address],
    [codeSnapshot.codes.transmitter.address.toLowerCase(), codeSnapshot.codes.transmitterImplementation.address],
  ])
  const block = { number: codeSnapshot.blockNumber, hash: codeSnapshot.blockHash }
  const state = {
    allowance: 0n, usdcBalance: 20_000_000n, ethBalance: 10n ** 18n, gas: 200_000n, gasPrice: 1_000_000_000n,
    nonce: 7n, paused: false, blacklisted: false, used: false, loseSendAck: false,
    transactions: new Map<string, Record<string, unknown>>(), receipts: new Map<string, Record<string, unknown>>(),
    calls: [] as { method: string; params: unknown[] }[], overrides: new Map<string, unknown>(),
    historicalBlocks: new Map<string, { number: string; hash: string }>(),
  }
  function registerWire(wire: string) {
    const tx = Transaction.from(wire)
    if (!tx.hash || !tx.from || !tx.to) throw new Error('Invalid fixture transaction.')
    const hash = tx.hash.toLowerCase()
    state.transactions.set(hash, { hash, from: tx.from, to: tx.to, input: tx.data, value: toQuantity(tx.value),
      nonce: toQuantity(tx.nonce), chainId: toQuantity(tx.chainId), gas: toQuantity(tx.gasLimit), gasPrice: toQuantity(tx.gasPrice!),
      blockHash: null, blockNumber: null })
    return hash
  }
  function finalize(hash: string, logs: Record<string, unknown>[], status = '0x1', includedBlock = block) {
    const tx = state.transactions.get(hash)
    if (!tx) throw new Error('Unknown fixture transaction.')
    Object.assign(tx, { blockHash: includedBlock.hash, blockNumber: includedBlock.number })
    state.receipts.set(hash, { transactionHash: hash, blockHash: includedBlock.hash, blockNumber: includedBlock.number, status, logs })
  }
  function contract(to: string, data: string): string {
    const key = to.toLowerCase()
    const abi = key === codeSnapshot.codes.usdc.address.toLowerCase() ? fixtureUsdcAbi
      : key === codeSnapshot.codes.messenger.address.toLowerCase() ? fixtureMessengerAbi
        : key === codeSnapshot.codes.minter.address.toLowerCase() ? fixtureMinterAbi : fixtureTransmitterAbi
    const call = abi.parseTransaction({ data })
    if (!call) throw new Error('Unknown fixture contract call.')
    const name = call.name
    const override = state.overrides.get(`${key}:${name}`)
    if (override !== undefined) return abi.encodeFunctionResult(name, [override])
    const values: Record<string, unknown> = {
      decimals: 6, symbol: 'USDC', paused: state.paused, isBlacklisted: state.blacklisted,
      balanceOf: state.usdcBalance, allowance: state.allowance, approve: true,
      localMessageTransmitter: codeSnapshot.codes.transmitter.address, messageBodyVersion: 1,
      localMinter: codeSnapshot.codes.minter.address, localTokenMessenger: codeSnapshot.codes.messenger.address,
      getLocalToken: codeSnapshot.codes.usdc.address,
      remoteTokenMessengers: fixtureSolanaMessengerWord, localDomain: 0, version: 1,
      signatureThreshold: fixtureAttesters.length, getNumEnabledAttesters: fixtureAttesters.length,
      getEnabledAttester: name === 'getEnabledAttester' ? fixtureAttesters[Number(call.args[0])]?.address : undefined, usedNonces: state.used ? 1 : 0,
      receiveMessage: true,
    }
    return name === 'depositForBurn' ? '0x' : abi.encodeFunctionResult(name, [values[name]])
  }
  const request: typeof fetch = async (_url, init) => {
    const requestBody = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] }
    const { id, method, params } = requestBody
    state.calls.push({ method, params })
    try {
      let result: unknown
      if (method === 'eth_chainId') result = '0x1'
      else if (method === 'eth_getBlockByNumber') result = state.historicalBlocks.get(String(params[0])) ?? block
      else if (method === 'eth_getCode') result = state.overrides.get(`code:${String(params[0]).toLowerCase()}:${String(params[1])}`)
        ?? state.overrides.get(`code:${String(params[0]).toLowerCase()}`) ?? addressCode.get(String(params[0]).toLowerCase()) ?? '0x'
      else if (method === 'eth_getStorageAt') result = zeroPadValue(implementations.get(String(params[0]).toLowerCase()) ?? '0x00', 32)
      else if (method === 'eth_call') { const call = params[0] as { to: string; data: string }; result = contract(call.to, call.data) }
      else if (method === 'eth_estimateGas') result = toQuantity(state.gas)
      else if (method === 'eth_gasPrice') result = toQuantity(state.gasPrice)
      else if (method === 'eth_getBalance') result = toQuantity(state.ethBalance)
      else if (method === 'eth_getTransactionCount') result = toQuantity(state.nonce)
      else if (method === 'eth_getTransactionByHash') result = state.transactions.get(String(params[0]).toLowerCase()) ?? null
      else if (method === 'eth_getTransactionReceipt') result = state.receipts.get(String(params[0]).toLowerCase()) ?? null
      else if (method === 'eth_sendRawTransaction') { result = registerWire(String(params[0])); if (state.loseSendAck) throw new Error('fixture lost acknowledgement') }
      else throw new Error(`Unsupported fixture RPC ${method}`)
      return Response.json({ jsonrpc: '2.0', id, result })
    } catch (error) {
      return Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: (error as Error).message } })
    }
  }
  const rpc = createNativeRpc({ evm: ['https://fixture.invalid'], solana: [] }, request)
  return { rpc, request, state, block, registerWire, finalize, address: getAddress(fixtureWallet.address) }
}
