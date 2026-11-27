import { Interface, Transaction, getAddress, getBytes, hexlify, keccak256, recoverAddress, toQuantity, zeroPadValue } from 'ethers'
import { PublicKey } from '@solana/web3.js'
import { assertCctpIntent, validateCctpAttestation, type CctpAttestation, type CctpIntent } from './cctpStatus'
import type { Eip1193Provider } from './externalWallets'
import { authorizeWalletConnectTransaction, isWalletConnectSigner } from './walletConnectSigner'
import type { NativeReview, NativeRpc } from './nativeSend'

// Circle CCTP V2 mainnet contracts; domains are CCTP domains, not chain IDs.
export const CCTP_ETHEREUM_DOMAIN = 0
export const CCTP_SOLANA_DOMAIN = 5
export const CCTP_ETHEREUM_CHAIN_ID = 1n
export const CCTP_FINALITY_STANDARD = 2000
export const CCTP_ETHEREUM_USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
export const CCTP_ETHEREUM_TOKEN_MESSENGER = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d'
export const CCTP_ETHEREUM_MESSAGE_TRANSMITTER = '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64'
export const CCTP_ETHEREUM_TOKEN_MINTER = '0xfd78EE919681417d192449715b2594ab58f5D002'
export const CCTP_SOLANA_TOKEN_MESSENGER = 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe'
export const CCTP_SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const CCTP_UNRESTRICTED_CALLER = `0x${'00'.repeat(32)}`

const maxUint256 = (1n << 256n) - 1n
const maxUint64 = (1n << 64n) - 1n
const secp256k1HalfOrder = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n
const sourceMessageBytes = 148 + 228
const zeroBytes32 = CCTP_UNRESTRICTED_CALLER

export type CctpV2Message = Readonly<{
  version: number; sourceDomain: number; destinationDomain: number; nonce: string
  sender: string; recipient: string; destinationCaller: string
  minFinalityThreshold: number; finalityThresholdExecuted: number; bodyVersion: number
  burnToken: string; mintRecipient: string; amount: string; messageSender: string
  maxFee: string; feeExecuted: string; expirationBlock: string
}>

export type CctpMessageExpected = Readonly<{
  sourceDomain: number; destinationDomain: number; sender: string; recipient: string
  destinationCaller: string; burnToken: string; mintRecipient: string; messageSender: string
  amount: string; maxFee: string; nonce?: string
}>

function fixedHex(value: unknown, bytes: number, label: string): string {
  if (typeof value !== 'string' || !new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(value)) {
    throw new Error(`Invalid ${label}.`)
  }
  return value.toLowerCase()
}

function unsigned(value: string, label: string, nonzero = false): bigint {
  if (!/^(0|[1-9][0-9]{0,77})$/.test(value)) throw new Error(`Invalid ${label}.`)
  const number = BigInt(value)
  if (number > maxUint256 || (nonzero && number === 0n)) throw new Error(`Invalid ${label}.`)
  return number
}

/** Decode the exact, hook-free Circle V2 burn message. Source events can have zero nonce/finality. */
export function parseCctpV2Message(messageHex: string): CctpV2Message {
  const normalized = fixedHex(messageHex, sourceMessageBytes, 'CCTP V2 message')
  const bytes = getBytes(normalized)
  const u32 = (offset: number) => Number(BigInt(hexlify(bytes.slice(offset, offset + 4))))
  const word = (offset: number) => hexlify(bytes.slice(offset, offset + 32)).toLowerCase()
  const uint = (offset: number) => BigInt(word(offset)).toString()
  const parsed: CctpV2Message = {
    version: u32(0), sourceDomain: u32(4), destinationDomain: u32(8), nonce: word(12),
    sender: word(44), recipient: word(76), destinationCaller: word(108),
    minFinalityThreshold: u32(140), finalityThresholdExecuted: u32(144), bodyVersion: u32(148),
    burnToken: word(152), mintRecipient: word(184), amount: uint(216), messageSender: word(248),
    maxFee: uint(280), feeExecuted: uint(312), expirationBlock: uint(344),
  }
  if (parsed.version !== 1 || parsed.bodyVersion !== 1) throw new Error('Unsupported CCTP message version.')
  return Object.freeze(parsed)
}

/** Bind an attested message to fields independently recovered from the finalized source burn. */
export function validateCctpV2Message(messageHex: string, expected: CctpMessageExpected): CctpV2Message {
  const message = parseCctpV2Message(messageHex)
  if (!((expected.sourceDomain === CCTP_ETHEREUM_DOMAIN && expected.destinationDomain === CCTP_SOLANA_DOMAIN)
    || (expected.sourceDomain === CCTP_SOLANA_DOMAIN && expected.destinationDomain === CCTP_ETHEREUM_DOMAIN))) {
    throw new Error('Unsupported CCTP route.')
  }
  if (message.sourceDomain !== expected.sourceDomain || message.destinationDomain !== expected.destinationDomain) {
    throw new Error('CCTP message route does not match the source burn.')
  }
  for (const field of ['sender', 'recipient', 'destinationCaller', 'burnToken', 'mintRecipient', 'messageSender'] as const) {
    if (message[field] !== fixedHex(expected[field], 32, `expected ${field}`)) throw new Error(`CCTP ${field} does not match the source burn.`)
  }
  if (message.destinationCaller !== zeroBytes32) throw new Error('CCTP destination caller must be unrestricted.')
  if (message.nonce === zeroBytes32 || (expected.nonce !== undefined && message.nonce !== fixedHex(expected.nonce, 32, 'expected nonce'))) {
    throw new Error('CCTP message nonce is missing or does not match.')
  }
  const amount = unsigned(expected.amount, 'CCTP amount', true)
  const maxFee = unsigned(expected.maxFee, 'CCTP max fee')
  if (amount > maxUint64 || BigInt(message.amount) !== amount || BigInt(message.maxFee) !== maxFee || maxFee >= amount || BigInt(message.feeExecuted) > maxFee) {
    throw new Error('CCTP amount or fee does not match the source burn.')
  }
  if (message.minFinalityThreshold !== CCTP_FINALITY_STANDARD || message.finalityThresholdExecuted < CCTP_FINALITY_STANDARD) {
    throw new Error('CCTP message has not reached standard finality.')
  }
  return message
}

/** Circle requires exactly threshold signatures, sorted by recovered enabled attester. */
export function verifyCctpAttestation(
  messageHex: string, attestationHex: string, trust: Readonly<{ attesters: readonly string[]; threshold: number }>,
): readonly string[] {
  parseCctpV2Message(messageHex)
  if (!Number.isSafeInteger(trust.threshold) || trust.threshold < 1 || trust.threshold > 64 || trust.threshold > trust.attesters.length) {
    throw new Error('Invalid CCTP attester threshold.')
  }
  const attestation = getBytes(fixedHex(attestationHex, trust.threshold * 65, 'CCTP attestation'))
  const enabled = new Set(trust.attesters.map(address => getAddress(address).toLowerCase()))
  if (enabled.size !== trust.attesters.length) throw new Error('Duplicate CCTP attester configuration.')
  const digest = keccak256(messageHex)
  const signers: string[] = []
  let previous = 0n
  for (let offset = 0; offset < attestation.length; offset += 65) {
    const signature = attestation.slice(offset, offset + 65)
    const s = BigInt(hexlify(signature.slice(32, 64)))
    if ((signature[64] !== 27 && signature[64] !== 28) || s === 0n || s > secp256k1HalfOrder) {
      throw new Error('Invalid CCTP attestation signature.')
    }
    let recovered: string
    try { recovered = getAddress(recoverAddress(digest, hexlify(signature))) } catch { throw new Error('Invalid CCTP attestation signature.') }
    const number = BigInt(recovered)
    if (number <= previous || !enabled.has(recovered.toLowerCase())) throw new Error('CCTP attestation signer is not enabled or sorted.')
    previous = number
    signers.push(recovered)
  }
  return Object.freeze(signers)
}

// Finalized Ethereum mainnet proxy/implementation snapshot, 2026-11-22.
// A Circle upgrade deliberately stops review until the new implementation is reviewed.
const deployments = [
  { address: CCTP_ETHEREUM_USDC, codeHash: '0xd80d4b7c890cb9d6a4893e6b52bc34b56b25335cb13716e0d1d31383e6b41505', slot: '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3', implementation: '0x43506849D7C04F9138D1A2050bbF3A0c054402dd', implementationHash: '0xcdfb7d322961af3acae7a8f7ee8b69c205b36f576cc5b077f170c7eb8ecbe3ea' },
  { address: CCTP_ETHEREUM_TOKEN_MESSENGER, codeHash: '0xd2c8d48075d832fb7d07f6db5545a1bee37fdf886325c441a8dd1cef4c9dae99', slot: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc', implementation: '0x555E272506C06e7E559d57418563742AFE363ec8', implementationHash: '0x6c864e374854e06fd5d42b3e9de53ef9ad4d863b83a8c5dd1cf6e2a67fd2b535' },
  { address: CCTP_ETHEREUM_MESSAGE_TRANSMITTER, codeHash: '0xd2c8d48075d832fb7d07f6db5545a1bee37fdf886325c441a8dd1cef4c9dae99', slot: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc', implementation: '0xa30C41865729C248067704d4DB9F38385Cbe1186', implementationHash: '0x297080a27a2eac52d1be79af05bfa640a70b9dbc80f68fbb9e8db530e44924fd' },
] as const

const usdcAbi = new Interface([
  'function decimals() view returns (uint8)', 'function symbol() view returns (string)',
  'function paused() view returns (bool)', 'function isBlacklisted(address) view returns (bool)',
  'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'event Approval(address indexed owner,address indexed spender,uint256 value)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
])
const messengerAbi = new Interface([
  'function localMessageTransmitter() view returns (address)', 'function localMinter() view returns (address)', 'function messageBodyVersion() view returns (uint32)',
  'function remoteTokenMessengers(uint32) view returns (bytes32)',
  'function depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)',
  'event DepositForBurn(address indexed burnToken,uint256 amount,address indexed depositor,bytes32 mintRecipient,uint32 destinationDomain,bytes32 destinationTokenMessenger,bytes32 destinationCaller,uint256 maxFee,uint32 indexed minFinalityThreshold,bytes hookData)',
])
const minterAbi = new Interface([
  'function paused() view returns (bool)', 'function localTokenMessenger() view returns (address)',
  'function getLocalToken(uint32,bytes32) view returns (address)',
])
const transmitterAbi = new Interface([
  'function paused() view returns (bool)',
  'function localDomain() view returns (uint32)', 'function version() view returns (uint32)',
  'function signatureThreshold() view returns (uint256)', 'function getNumEnabledAttesters() view returns (uint256)',
  'function getEnabledAttester(uint256) view returns (address)', 'function usedNonces(bytes32) view returns (uint256)',
  'function receiveMessage(bytes,bytes) returns (bool)', 'event MessageSent(bytes message)',
  'event MessageReceived(address indexed caller,uint32 sourceDomain,bytes32 indexed nonce,bytes32 sender,uint32 indexed finalityThresholdExecuted,bytes messageBody)',
])

const wordAddress = (address: string) => zeroPadValue(getAddress(address), 32).toLowerCase()
const wordSolana = (address: string) => hexlify(new PublicKey(address).toBytes()).toLowerCase()
const asQuantity = (value: unknown, label: string): bigint => {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) throw new Error(`Invalid Ethereum ${label}.`)
  const result = BigInt(value)
  if (result > maxUint256) throw new Error(`Invalid Ethereum ${label}.`)
  return result
}
const asObject = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Ethereum RPC response.')
  return value as Record<string, unknown>
}
const readEvm = (rpc: NativeRpc, method: string, params: unknown[]) => rpc.read('evm', method, params, result => result)

async function callContract(rpc: NativeRpc, to: string, abi: Interface, method: string, args: readonly unknown[], block: string, from?: string) {
  const data = abi.encodeFunctionData(method, args)
  const result = await readEvm(rpc, 'eth_call', [{ to, data, ...(from ? { from } : {}) }, block])
  if (typeof result !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(result)) throw new Error(`Invalid ${method} response.`)
  try { return abi.decodeFunctionResult(method, result) } catch { throw new Error(`Invalid ${method} response.`) }
}

async function finalizedBlock(rpc: NativeRpc): Promise<{ number: string; hash: string }> {
  const block = asObject(await readEvm(rpc, 'eth_getBlockByNumber', ['finalized', false]))
  const number = toQuantity(asQuantity(block.number, 'finalized block'))
  const hash = fixedHex(block.hash, 32, 'finalized block hash')
  return { number, hash }
}

async function boundedReads(tasks: Array<() => Promise<void>>) {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(6, tasks.length) }, async () => {
    while (next < tasks.length) await tasks[next++]()
  }))
}

/** Verify chain-selected finalized runtime bytes, proxy implementations, and Circle linkage. */
export async function verifyCctpEthereumDeployment(rpc: NativeRpc): Promise<{ number: string; hash: string }> {
  const block = await finalizedBlock(rpc)
  const tasks: Array<() => Promise<void>> = []
  for (const deployment of deployments) {
    for (const at of [block.number, 'latest']) {
      tasks.push(async () => {
        const code = await readEvm(rpc, 'eth_getCode', [deployment.address, at])
        if (typeof code !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(code) || keccak256(code) !== deployment.codeHash)
          throw new Error('The Ethereum CCTP or USDC contract code changed; review the deployment before continuing.')
      }, async () => {
        const slot = fixedHex(await readEvm(rpc, 'eth_getStorageAt', [deployment.address, deployment.slot, at]), 32, 'implementation slot')
        if (getAddress(`0x${slot.slice(-40)}`) !== getAddress(deployment.implementation)) throw new Error('The Ethereum CCTP or USDC implementation changed.')
      }, async () => {
        const code = await readEvm(rpc, 'eth_getCode', [deployment.implementation, at])
        if (typeof code !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(code) || keccak256(code) !== deployment.implementationHash)
          throw new Error('The Ethereum CCTP or USDC implementation code changed.')
      })
    }
  }
  for (const at of [block.number, 'latest']) {
    tasks.push(async () => {
      const code = await readEvm(rpc, 'eth_getCode', [CCTP_ETHEREUM_TOKEN_MINTER, at])
      if (typeof code !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(code)
        || keccak256(code) !== '0xfc330d52b7656b971ef47bbb8cd44877181fbc9ac0fe76cb4cb5bb364a992eff')
        throw new Error('The Ethereum Circle TokenMinter code changed.')
    })
    for (const [address, abi, method, args, expected] of [
      [CCTP_ETHEREUM_TOKEN_MESSENGER, messengerAbi, 'localMinter', [], CCTP_ETHEREUM_TOKEN_MINTER],
      [CCTP_ETHEREUM_TOKEN_MINTER, minterAbi, 'localTokenMessenger', [], CCTP_ETHEREUM_TOKEN_MESSENGER],
      [CCTP_ETHEREUM_TOKEN_MINTER, minterAbi, 'getLocalToken', [CCTP_SOLANA_DOMAIN, wordSolana(CCTP_SOLANA_USDC)], CCTP_ETHEREUM_USDC],
    ] as const) tasks.push(async () => {
      const value = await callContract(rpc, address, abi, method, args, at)
      if (getAddress(value[0]) !== expected) throw new Error('The Circle USDC token mapping changed.')
    })
  }
  const identities: Array<() => Promise<void>> = [
    async () => { if ((await callContract(rpc, CCTP_ETHEREUM_USDC, usdcAbi, 'decimals', [], block.number))[0] !== 6n) throw new Error('The USDC decimals changed.') },
    async () => { if ((await callContract(rpc, CCTP_ETHEREUM_USDC, usdcAbi, 'symbol', [], block.number))[0] !== 'USDC') throw new Error('The USDC symbol changed.') },
    async () => { if (getAddress((await callContract(rpc, CCTP_ETHEREUM_TOKEN_MESSENGER, messengerAbi, 'localMessageTransmitter', [], block.number))[0]) !== CCTP_ETHEREUM_MESSAGE_TRANSMITTER) throw new Error('The Circle transmitter changed.') },
    async () => { if ((await callContract(rpc, CCTP_ETHEREUM_TOKEN_MESSENGER, messengerAbi, 'messageBodyVersion', [], block.number))[0] !== 1n) throw new Error('The Circle message version changed.') },
    async () => { if (String((await callContract(rpc, CCTP_ETHEREUM_TOKEN_MESSENGER, messengerAbi, 'remoteTokenMessengers', [CCTP_SOLANA_DOMAIN], block.number))[0]).toLowerCase() !== wordSolana(CCTP_SOLANA_TOKEN_MESSENGER)) throw new Error('The Circle remote messenger changed.') },
    async () => { if ((await callContract(rpc, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'localDomain', [], block.number))[0] !== 0n) throw new Error('The Circle domain changed.') },
    async () => { if ((await callContract(rpc, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'version', [], block.number))[0] !== 1n) throw new Error('The Circle message version changed.') },
  ]
  tasks.push(...identities)
  await boundedReads(tasks)
  const check = asObject(await readEvm(rpc, 'eth_getBlockByNumber', [block.number, false]))
  if (fixedHex(check.hash, 32, 'block hash') !== block.hash) throw new Error('Ethereum finalized block changed during review.')
  return block
}

async function verifyHistoricalCctpEthereumCode(rpc: NativeRpc, block: string) {
  const tasks: Array<() => Promise<void>> = []
  for (const deployment of deployments) {
    tasks.push(async () => {
      const code = await readEvm(rpc, 'eth_getCode', [deployment.address, block])
      if (typeof code !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(code) || keccak256(code) !== deployment.codeHash)
        throw new Error('The finalized transaction used a different Circle deployment.')
    }, async () => {
      const slot = fixedHex(await readEvm(rpc, 'eth_getStorageAt', [deployment.address, deployment.slot, block]), 32, 'implementation slot')
      if (getAddress(`0x${slot.slice(-40)}`) !== getAddress(deployment.implementation))
        throw new Error('The finalized transaction used a different Circle implementation.')
    }, async () => {
      const code = await readEvm(rpc, 'eth_getCode', [deployment.implementation, block])
      if (typeof code !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(code) || keccak256(code) !== deployment.implementationHash)
        throw new Error('The finalized transaction used a different Circle implementation code.')
    })
  }
  tasks.push(async () => {
    const code = await readEvm(rpc, 'eth_getCode', [CCTP_ETHEREUM_TOKEN_MINTER, block])
    if (typeof code !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(code)
      || keccak256(code) !== '0xfc330d52b7656b971ef47bbb8cd44877181fbc9ac0fe76cb4cb5bb364a992eff')
      throw new Error('The finalized transaction used a different Circle TokenMinter.')
  })
  await boundedReads(tasks)
}

function expectedMessage(intent: CctpIntent): CctpMessageExpected {
  assertCctpIntent(intent)
  const ethereumSource = intent.sourceNetwork === 'ethereum'
  return {
    sourceDomain: ethereumSource ? CCTP_ETHEREUM_DOMAIN : CCTP_SOLANA_DOMAIN,
    destinationDomain: ethereumSource ? CCTP_SOLANA_DOMAIN : CCTP_ETHEREUM_DOMAIN,
    sender: ethereumSource ? wordAddress(CCTP_ETHEREUM_TOKEN_MESSENGER) : wordSolana(CCTP_SOLANA_TOKEN_MESSENGER),
    recipient: ethereumSource ? wordSolana(CCTP_SOLANA_TOKEN_MESSENGER) : wordAddress(CCTP_ETHEREUM_TOKEN_MESSENGER),
    destinationCaller: zeroBytes32,
    burnToken: ethereumSource ? wordAddress(CCTP_ETHEREUM_USDC) : wordSolana(CCTP_SOLANA_USDC),
    mintRecipient: ethereumSource ? wordSolana(intent.mintRecipient) : wordAddress(intent.mintRecipient),
    messageSender: ethereumSource ? wordAddress(intent.sourceOwner) : wordSolana(intent.sourceOwner),
    amount: intent.amountUnits, maxFee: intent.maxFeeUnits,
  }
}

function checkedSourceMessage(intent: CctpIntent, sourceMessage: string): CctpV2Message {
  const expected = expectedMessage(intent)
  const message = parseCctpV2Message(sourceMessage)
  for (const key of ['sourceDomain', 'destinationDomain', 'sender', 'recipient', 'destinationCaller', 'burnToken', 'mintRecipient', 'messageSender', 'amount', 'maxFee'] as const) {
    if (message[key] !== expected[key]) throw new Error(`Source CCTP ${key} does not match the reviewed transfer.`)
  }
  if (message.minFinalityThreshold !== CCTP_FINALITY_STANDARD || message.nonce !== zeroBytes32 || message.finalityThresholdExecuted !== 0
    || message.feeExecuted !== '0' || message.expirationBlock !== '0') throw new Error('CCTP source message is not the original burn event.')
  return message
}

export function cctpEthereumBurnData(intent: CctpIntent): string {
  assertCctpIntent(intent)
  if (intent.sourceNetwork !== 'ethereum' || intent.destinationNetwork !== 'solana') throw new Error('The source is not Ethereum.')
  return messengerAbi.encodeFunctionData('depositForBurn', [BigInt(intent.amountUnits), CCTP_SOLANA_DOMAIN,
    wordSolana(intent.mintRecipient), CCTP_ETHEREUM_USDC, zeroBytes32, BigInt(intent.maxFeeUnits), CCTP_FINALITY_STANDARD]).toLowerCase()
}

export async function readCctpEthereumAllowance(rpc: NativeRpc, owner: string) {
  await verifyCctpEthereumDeployment(rpc)
  const account = getAddress(owner)
  const [balance, allowance] = await Promise.all([
    callContract(rpc, CCTP_ETHEREUM_USDC, usdcAbi, 'balanceOf', [account], 'latest'),
    callContract(rpc, CCTP_ETHEREUM_USDC, usdcAbi, 'allowance', [account, CCTP_ETHEREUM_TOKEN_MESSENGER], 'latest'),
  ])
  return { balanceUnits: String(balance[0]), allowanceUnits: String(allowance[0]) }
}

/** Provisional destination check; the attested receive must still be simulated and reviewed. */
export async function readCctpEthereumDestinationReadiness(rpc: NativeRpc, intent: CctpIntent, payerAddress: string) {
  assertCctpIntent(intent)
  if (intent.destinationNetwork !== 'ethereum') throw new Error('The destination is not Ethereum.')
  const payer = getAddress(payerAddress)
  await verifyCctpEthereumDeployment(rpc)
  const [usdcPaused, minterPaused, transmitterPaused, blacklisted, balanceValue, gasPriceValue] = await Promise.all([
    callContract(rpc, CCTP_ETHEREUM_USDC, usdcAbi, 'paused', [], 'latest'),
    callContract(rpc, CCTP_ETHEREUM_TOKEN_MINTER, minterAbi, 'paused', [], 'latest'),
    callContract(rpc, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'paused', [], 'latest'),
    callContract(rpc, CCTP_ETHEREUM_USDC, usdcAbi, 'isBlacklisted', [intent.destinationOwner], 'latest'),
    readEvm(rpc, 'eth_getBalance', [payer, 'pending']),
    readEvm(rpc, 'eth_gasPrice', []),
  ])
  if (usdcPaused[0] !== false || minterPaused[0] !== false || transmitterPaused[0] !== false || blacklisted[0] !== false) {
    throw new Error('The Ethereum destination is paused or the USDC recipient is restricted.')
  }
  const balance = asQuantity(balanceValue, 'destination payer balance')
  const gasPrice = asQuantity(gasPriceValue, 'gas price')
  // A real receive cannot be estimated before an attestation exists.
  const provisionalGas = 1_000_000n
  const minimumFee = provisionalGas * gasPrice
  if (gasPrice === 0n || minimumFee > maxUint256 || balance < minimumFee) {
    throw new Error('The Ethereum destination payer lacks provisional gas headroom.')
  }
  return { payer, balanceUnits: balance.toString(), provisionalGasUnits: provisionalGas.toString(), provisionalFeeUnits: minimumFee.toString() }
}

async function attesterTrust(rpc: NativeRpc, block: string) {
  const [thresholdValue, countValue] = await Promise.all([
    callContract(rpc, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'signatureThreshold', [], block),
    callContract(rpc, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'getNumEnabledAttesters', [], block),
  ])
  const threshold = Number(thresholdValue[0]), count = Number(countValue[0])
  if (!Number.isSafeInteger(count) || count < 1 || count > 64 || !Number.isSafeInteger(threshold) || threshold < 1 || threshold > count) {
    throw new Error('Invalid Circle on-chain attester configuration.')
  }
  const rows = await Promise.all(Array.from({ length: count }, (_, i) =>
    callContract(rpc, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'getEnabledAttester', [i], block)))
  return { threshold, attesters: rows.map(row => getAddress(row[0])) }
}

function transactionHash(value: unknown): string { return fixedHex(value, 32, 'Ethereum transaction hash') }
function sameAddress(value: unknown, expected: string): boolean {
  try { return typeof value === 'string' && getAddress(value) === getAddress(expected) } catch { return false }
}
function validLogs(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error('Ethereum transaction logs are unavailable.')
  return value.map(asObject)
}
function logsFor(logs: readonly Record<string, unknown>[], address: string, abi: Interface, name: string) {
  return logs.flatMap(log => {
    if (!sameAddress(log.address, address) || log.removed === true || !Array.isArray(log.topics) || typeof log.data !== 'string') return []
    try {
      const parsed = abi.parseLog({ topics: log.topics as string[], data: log.data })
      return parsed?.name === name ? [parsed] : []
    } catch { return [] }
  })
}

async function finalizedReceipt(rpc: NativeRpc, reference: string) {
  const hash = transactionHash(reference)
  const [transactionValue, receiptValue] = await Promise.all([
    rpc.read('evm', 'eth_getTransactionByHash', [hash], value => value, true),
    rpc.read('evm', 'eth_getTransactionReceipt', [hash], value => value, true),
  ])
  if (transactionValue === null || receiptValue === null) return null
  const transaction = asObject(transactionValue), receipt = asObject(receiptValue)
  if (transactionHash(transaction.hash) !== hash || transactionHash(receipt.transactionHash) !== hash) throw new Error('Ethereum receipt does not match the original transaction.')
  const blockNumber = asQuantity(receipt.blockNumber, 'receipt block')
  const blockHash = fixedHex(receipt.blockHash, 32, 'receipt block hash')
  const finalized = await finalizedBlock(rpc)
  if (blockNumber > asQuantity(finalized.number, 'finalized block')) return null
  const canonical = asObject(await readEvm(rpc, 'eth_getBlockByNumber', [toQuantity(blockNumber), false]))
  if (fixedHex(canonical.hash, 32, 'canonical block hash') !== blockHash || transaction.blockHash !== receipt.blockHash
    || asQuantity(transaction.blockNumber, 'transaction block') !== blockNumber) throw new Error('Ethereum transaction is not in the finalized canonical block.')
  const status = asQuantity(receipt.status, 'receipt status')
  if (status !== 0n && status !== 1n) throw new Error('Invalid Ethereum receipt status.')
  return { transaction, receipt, status, blockNumber: toQuantity(blockNumber), logs: validLogs(receipt.logs) }
}

function checkTransaction(transaction: Record<string, unknown>, payer: string, to: string, data: string, nonce?: number, limits?: { gas: string; gasPrice: string }) {
  if (!sameAddress(transaction.from, payer) || !sameAddress(transaction.to, to) || typeof transaction.input !== 'string'
    || transaction.input.toLowerCase() !== data.toLowerCase() || asQuantity(transaction.value, 'transaction value') !== 0n
    || (transaction.chainId !== undefined && asQuantity(transaction.chainId, 'chain id') !== CCTP_ETHEREUM_CHAIN_ID)
    || (nonce !== undefined && asQuantity(transaction.nonce, 'transaction nonce') !== BigInt(nonce))) {
    throw new Error('Ethereum transaction does not match the reviewed transfer.')
  }
  if (limits && (asQuantity(transaction.gas, 'transaction gas') > BigInt(limits.gas)
    || asQuantity(transaction.maxFeePerGas ?? transaction.gasPrice, 'transaction gas price') > BigInt(limits.gasPrice))) {
    throw new Error('Ethereum transaction exceeds the reviewed network fee.')
  }
}

/** Recover the original emitted message only from the finalized, matching Ethereum burn. */
export async function readCctpEthereumBurn(intent: CctpIntent, sourceTransaction: string, rpc: NativeRpc) {
  assertCctpIntent(intent)
  if (intent.sourceNetwork !== 'ethereum') throw new Error('The original burn is not on Ethereum.')
  await verifyCctpEthereumDeployment(rpc)
  const proof = await finalizedReceipt(rpc, sourceTransaction)
  if (!proof || proof.status !== 1n) throw new Error('The original Ethereum burn is not finalized successfully.')
  await verifyHistoricalCctpEthereumCode(rpc, proof.blockNumber)
  checkTransaction(proof.transaction, intent.sourceOwner, CCTP_ETHEREUM_TOKEN_MESSENGER, cctpEthereumBurnData(intent))
  const sent = logsFor(proof.logs, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'MessageSent')
  const burns = logsFor(proof.logs, CCTP_ETHEREUM_TOKEN_MESSENGER, messengerAbi, 'DepositForBurn')
  if (sent.length !== 1 || burns.length !== 1) throw new Error('Ethereum burn did not emit exactly one Circle message.')
  const sourceMessage = String(sent[0].args.message).toLowerCase()
  checkedSourceMessage(intent, sourceMessage)
  const args = burns[0].args
  if (!sameAddress(args.burnToken, CCTP_ETHEREUM_USDC) || !sameAddress(args.depositor, intent.sourceOwner)
    || args.amount !== BigInt(intent.amountUnits) || String(args.mintRecipient).toLowerCase() !== wordSolana(intent.mintRecipient)
    || args.destinationDomain !== 5n || String(args.destinationTokenMessenger).toLowerCase() !== wordSolana(CCTP_SOLANA_TOKEN_MESSENGER)
    || String(args.destinationCaller).toLowerCase() !== zeroBytes32 || args.maxFee !== BigInt(intent.maxFeeUnits)
    || args.minFinalityThreshold !== 2000n || args.hookData !== '0x') throw new Error('Ethereum burn event does not match the reviewed transfer.')
  return { sourceMessage, sourceTransaction: transactionHash(sourceTransaction), blockNumber: proof.blockNumber }
}

export type CctpEthereumPhase = 'approval' | 'burn' | 'receive'
export type CctpSolanaBurnReader = (intent: CctpIntent, sourceTransaction: string, signal?: AbortSignal) => Promise<{ sourceMessage: string; sourceTransaction: string; slot: number }>
export type CctpEthereumReview = Readonly<{
  phase: CctpEthereumPhase; intent: CctpIntent; payer: string; to: string; data: string
  gas: string; gasPrice: string; feeUnits: string; nonce: number; expiresAt: number
  attestation?: CctpAttestation; sourceMessage?: string
}>
export type CctpEthereumPending = Readonly<{
  version: 1; review: CctpEthereumReview; reference: string | null; external: boolean; acknowledged: boolean
}>
export type CctpEthereumSigner =
  | { kind: 'local'; sign: (transaction: { to: string; data: string; value: bigint; gasLimit: bigint; gasPrice: bigint; chainId: number; nonce: number; type: number }) => Promise<string> }
  | { kind: 'external'; provider: Eip1193Provider }
export type CctpEthereumReviewInput = {
  rpc: NativeRpc; phase: CctpEthereumPhase | 'source'; intent: CctpIntent; payer: string
  expiresAt?: number; reviewDurationMs?: number
  attestation?: CctpAttestation; readSolanaBurn?: CctpSolanaBurnReader; now?: () => number
}

/** Read-only quote of one explicit Ethereum approval, burn, or receive action. */
export async function reviewCctpEthereum(input: CctpEthereumReviewInput): Promise<CctpEthereumReview> {
  const { rpc, intent } = input
  const requested = input.phase
  assertCctpIntent(intent)
  if (!['approval', 'burn', 'receive', 'source'].includes(requested)) throw new Error('Invalid Ethereum bridge phase.')
  const now = input.now?.() ?? Date.now()
  if ((input.expiresAt === undefined) === (input.reviewDurationMs === undefined)) throw new Error('Choose one Ethereum review expiry.')
  if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now || input.expiresAt > now + 120_000))
    throw new Error('The Ethereum bridge review has expired.')
  if (input.reviewDurationMs !== undefined && (!Number.isSafeInteger(input.reviewDurationMs) || input.reviewDurationMs < 1000 || input.reviewDurationMs > 120_000))
    throw new Error('Invalid Ethereum review duration.')
  const payer = getAddress(input.payer)
  const source = intent.sourceNetwork === 'ethereum'
  if ((requested === 'receive') === source || (source && payer !== getAddress(intent.sourceOwner))) throw new Error('The payer does not match this bridge phase.')
  const block = await verifyCctpEthereumDeployment(rpc)
  let to: string, data: string, sourceMessage: string | undefined
  let phase: CctpEthereumPhase = requested === 'source' ? 'burn' : requested
  if (requested !== 'receive') {
    const [balance, allowance] = await Promise.all([
      callContract(rpc, CCTP_ETHEREUM_USDC, usdcAbi, 'balanceOf', [payer], 'latest'),
      callContract(rpc, CCTP_ETHEREUM_USDC, usdcAbi, 'allowance', [payer, CCTP_ETHEREUM_TOKEN_MESSENGER], 'latest'),
    ])
    const amount = BigInt(intent.amountUnits)
    if (balance[0] < amount) throw new Error('The Ethereum wallet does not have enough native USDC.')
    if (requested === 'source') phase = allowance[0] < amount ? 'approval' : 'burn'
    if (phase === 'approval') {
      if (allowance[0] >= amount) throw new Error('The exact USDC amount is already approved.')
      to = CCTP_ETHEREUM_USDC
      data = usdcAbi.encodeFunctionData('approve', [CCTP_ETHEREUM_TOKEN_MESSENGER, amount]).toLowerCase()
    } else {
      if (allowance[0] < amount) throw new Error('Approve the exact USDC amount before reviewing the burn.')
      to = CCTP_ETHEREUM_TOKEN_MESSENGER
      data = cctpEthereumBurnData(intent)
    }
  } else {
    if (!input.attestation || !input.readSolanaBurn) throw new Error('A verified original Solana burn and Circle attestation are required.')
    const sourceProof = await input.readSolanaBurn(intent, input.attestation.sourceTransaction)
    if (sourceProof.sourceTransaction !== input.attestation.sourceTransaction) throw new Error('The Solana source reference changed.')
    sourceMessage = sourceProof.sourceMessage
    checkedSourceMessage(intent, sourceMessage)
    validateCctpAttestation(intent, sourceMessage, input.attestation)
    validateCctpV2Message(input.attestation.message, expectedMessage(intent))
    verifyCctpAttestation(input.attestation.message, input.attestation.attestation, await attesterTrust(rpc, block.number))
    const used = await callContract(rpc, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'usedNonces', [input.attestation.nonce], 'latest')
    if (used[0] !== 0n) throw new Error('This Circle message nonce has already been used; reconcile the original mint.')
    to = CCTP_ETHEREUM_MESSAGE_TRANSMITTER
    data = transmitterAbi.encodeFunctionData('receiveMessage', [input.attestation.message, input.attestation.attestation]).toLowerCase()
  }
  const [simulated, gasResult, gasPriceResult, balanceResult, nonceResult] = await Promise.all([
    readEvm(rpc, 'eth_call', [{ from: payer, to, data, value: '0x0' }, 'latest']),
    readEvm(rpc, 'eth_estimateGas', [{ from: payer, to, data, value: '0x0' }]), readEvm(rpc, 'eth_gasPrice', []),
    readEvm(rpc, 'eth_getBalance', [payer, 'pending']), readEvm(rpc, 'eth_getTransactionCount', [payer, 'pending']),
  ])
  if (typeof simulated !== 'string') throw new Error('Ethereum bridge simulation returned invalid data.')
  if (phase === 'approval' && usdcAbi.decodeFunctionResult('approve', simulated)[0] !== true) throw new Error('USDC approval simulation failed.')
  if (phase === 'burn' && simulated !== '0x') throw new Error('CCTP burn simulation returned unexpected data.')
  if (phase === 'receive' && transmitterAbi.decodeFunctionResult('receiveMessage', simulated)[0] !== true) throw new Error('CCTP receive simulation failed.')
  const estimate = asQuantity(gasResult, 'gas estimate'), gasPrice = asQuantity(gasPriceResult, 'gas price')
  const balance = asQuantity(balanceResult, 'balance'), nonce = asQuantity(nonceResult, 'nonce')
  const gas = (estimate * 12n + 9n) / 10n, fee = gas * gasPrice
  if (!gas || !gasPrice || gas > maxUint64 || fee > maxUint256 || nonce > BigInt(Number.MAX_SAFE_INTEGER) || balance < fee) {
    throw new Error('The Ethereum payer cannot cover the estimated network fee.')
  }
  const completedAt = input.now?.() ?? Date.now()
  if (completedAt < now || (input.expiresAt !== undefined && completedAt >= input.expiresAt)) throw new Error('The Ethereum bridge review has expired.')
  const expiresAt = input.expiresAt ?? completedAt + input.reviewDurationMs!
  return Object.freeze({ phase, intent: Object.freeze({ ...intent }), payer, to, data, gas: gas.toString(), gasPrice: gasPrice.toString(),
    feeUnits: fee.toString(), nonce: Number(nonce), expiresAt,
    ...(input.attestation ? { attestation: Object.freeze({ ...input.attestation }) } : {}), ...(sourceMessage ? { sourceMessage } : {}) })
}

export class CctpSubmissionPendingError extends Error {
  readonly pending: CctpEthereumPending
  constructor(message: string, pending: CctpEthereumPending, cause?: unknown) {
    super(message, { cause })
    this.name = 'CctpSubmissionPendingError'
    this.pending = pending
  }
}

/** EIP-1193 explicitly reports that the user rejected this exact wallet request. */
export class CctpUserRejectedError extends Error {
  readonly pending: CctpEthereumPending
  constructor(pending: CctpEthereumPending, cause: unknown) {
    super('The wallet request was rejected before submission.', { cause })
    this.name = 'CctpUserRejectedError'
    this.pending = pending
  }
}

/** The durable handoff exists, but no signer or broadcast method was invoked. */
export class CctpHandoffNotInvokedError extends Error {
  readonly pending: CctpEthereumPending
  constructor(pending: CctpEthereumPending, cause?: unknown) {
    super('The reviewed action changed before the wallet or RPC was invoked.', { cause })
    this.name = 'CctpHandoffNotInvokedError'
    this.pending = pending
  }
}

function requireCurrentHandoff(input: { isCurrent: () => boolean; now?: () => number }, pending: CctpEthereumPending) {
  try {
    if (!input.isCurrent() || (input.now?.() ?? Date.now()) >= pending.review.expiresAt) throw new Error('Review expired.')
  } catch (error) {
    throw new CctpHandoffNotInvokedError(pending, error)
  }
}

async function checkExternalPayer(provider: Eip1193Provider, payer: string) {
  const [chain, accounts] = await Promise.all([
    provider.request({ method: 'eth_chainId' }), provider.request({ method: 'eth_accounts' }),
  ])
  if (asQuantity(chain, 'wallet chain') !== CCTP_ETHEREUM_CHAIN_ID || !Array.isArray(accounts)
    || !accounts.some(account => sameAddress(account, payer))) throw new Error('The connected wallet no longer controls the reviewed Ethereum account on mainnet.')
}

function reviewedSignedReference(review: CctpEthereumReview, wire: string): string {
  let transaction: Transaction
  try { transaction = Transaction.from(wire) } catch { throw new Error('The Ethereum signer returned an invalid transaction.') }
  if (!transaction.hash || !transaction.from || !sameAddress(transaction.from, review.payer) || !sameAddress(transaction.to, review.to)
    || transaction.chainId !== CCTP_ETHEREUM_CHAIN_ID || transaction.type !== 0 || transaction.nonce !== review.nonce
    || transaction.value !== 0n || transaction.data.toLowerCase() !== review.data || transaction.gasLimit !== BigInt(review.gas)
    || transaction.gasPrice !== BigInt(review.gasPrice)) throw new Error('The signed transaction does not match the reviewed Ethereum action.')
  return transactionHash(transaction.hash)
}

/** persist must atomically claim the operation and durably store each handoff before returning. */
export async function submitCctpEthereum(input: {
  rpc: NativeRpc; review: CctpEthereumReview; signer: CctpEthereumSigner
  persist: (pending: CctpEthereumPending) => Promise<void>; isCurrent: () => boolean
  readSolanaBurn?: CctpSolanaBurnReader; now?: () => number
  refreshAttestation?: (intent: CctpIntent, sourceTransaction: string, sourceMessage: string) => Promise<CctpAttestation | null>
}): Promise<CctpEthereumPending> {
  const { rpc, review, signer } = input
  if (!input.isCurrent()) throw new Error('The bridge review changed.')
  if (review.phase === 'receive') {
    if (!review.attestation || !review.sourceMessage || !input.refreshAttestation) throw new Error('Refresh the original Circle attestation before submission.')
    const refreshed = await input.refreshAttestation(review.intent, review.attestation.sourceTransaction, review.sourceMessage)
    if (!refreshed || refreshed.sourceTransaction !== review.attestation.sourceTransaction
      || refreshed.message.toLowerCase() !== review.attestation.message.toLowerCase()
      || refreshed.attestation.toLowerCase() !== review.attestation.attestation.toLowerCase()
      || refreshed.nonce.toLowerCase() !== review.attestation.nonce.toLowerCase()
      || refreshed.feeUnits !== review.attestation.feeUnits || refreshed.receiveUnits !== review.attestation.receiveUnits) {
      throw new Error('The Circle attestation changed; review the receive action again.')
    }
  }
  const fresh = await reviewCctpEthereum({ rpc, phase: review.phase, intent: review.intent, payer: review.payer, expiresAt: review.expiresAt,
    attestation: review.attestation, readSolanaBurn: input.readSolanaBurn, now: input.now })
  if (fresh.to !== review.to || fresh.data !== review.data || fresh.payer !== review.payer || fresh.nonce !== review.nonce
    || BigInt(fresh.gas) > BigInt(review.gas) || BigInt(fresh.gasPrice) > BigInt(review.gasPrice) || fresh.sourceMessage !== review.sourceMessage
    || BigInt(review.gas) * BigInt(review.gasPrice) !== BigInt(review.feeUnits)) throw new Error('The Ethereum bridge review changed; review it again.')
  const balance = asQuantity(await readEvm(rpc, 'eth_getBalance', [review.payer, 'pending']), 'balance')
  if (balance < BigInt(review.feeUnits)) throw new Error('The Ethereum wallet cannot cover the reviewed network fee.')
  if (!input.isCurrent()) throw new Error('The bridge review changed.')
  let pending: CctpEthereumPending
  if (signer.kind === 'local') {
    const transfer: NativeReview = { chain: 'evm', intent: { accountId: 'cctp', chain: 'evm', from: review.payer, to: review.to, units: 0n },
      gas: BigInt(review.gas), fee: { type: 0, gasPrice: BigInt(review.gasPrice) },
      feeUnits: BigInt(review.feeUnits), nonce: review.nonce }
    const broadcast = await rpc.broadcaster(transfer)
    const wire = await signer.sign({ to: review.to, data: review.data, value: 0n, gasLimit: BigInt(review.gas),
      gasPrice: BigInt(review.gasPrice), chainId: 1, nonce: review.nonce, type: 0 })
    const reference = reviewedSignedReference(review, wire)
    if (!input.isCurrent() || (input.now?.() ?? Date.now()) >= review.expiresAt) throw new Error('The bridge review expired before submission.')
    pending = Object.freeze({ version: 1, review, reference, external: false, acknowledged: false })
    await input.persist(pending)
    try {
      requireCurrentHandoff(input, pending)
      const returned = transactionHash(await broadcast(wire))
      if (returned !== reference) throw new Error('The RPC returned a different transaction hash.')
      const acknowledged = Object.freeze({ ...pending, acknowledged: true })
      try { await input.persist(acknowledged) } catch (error) { throw new CctpSubmissionPendingError('The transaction was submitted but its acknowledgement could not be saved.', acknowledged, error) }
      return acknowledged
    } catch (error) {
      if (error instanceof CctpSubmissionPendingError || error instanceof CctpHandoffNotInvokedError) throw error
      throw new CctpSubmissionPendingError('The Ethereum submission may be pending. Reconcile the original hash before taking another action.', pending, error)
    }
  }
  await checkExternalPayer(signer.provider, review.payer)
  if (!input.isCurrent() || (input.now?.() ?? Date.now()) >= review.expiresAt) throw new Error('The bridge review expired before wallet handoff.')
  pending = Object.freeze({ version: 1, review, reference: null, external: true, acknowledged: false })
  await input.persist(pending)
  try {
    requireCurrentHandoff(input, pending)
    const transaction = { from: review.payer, to: review.to, data: review.data, value: '0x0',
      gas: toQuantity(BigInt(review.gas)), gasPrice: toQuantity(BigInt(review.gasPrice)),
      nonce: toQuantity(review.nonce), chainId: '0x1' }
    if (isWalletConnectSigner(signer.provider)) {
      try { authorizeWalletConnectTransaction(signer.provider, transaction, review.expiresAt) }
      catch (error) { throw new CctpHandoffNotInvokedError(pending, error) }
    }
    let result: unknown
    try {
      result = await signer.provider.request({ method: 'eth_sendTransaction', params: [transaction] })
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 4001) throw new CctpUserRejectedError(pending, error)
      throw error
    }
    const reference = transactionHash(result)
    const acknowledged = Object.freeze({ ...pending, reference, acknowledged: true })
    try { await input.persist(acknowledged) } catch (error) { throw new CctpSubmissionPendingError('The wallet returned a hash but its acknowledgement could not be saved.', acknowledged, error) }
    return acknowledged
  } catch (error) {
    if (error instanceof CctpSubmissionPendingError || error instanceof CctpUserRejectedError || error instanceof CctpHandoffNotInvokedError) throw error
    throw new CctpSubmissionPendingError('The wallet handoff may have submitted a transaction. Recover its original hash before trying again.', pending, error)
  }
}

/** Recover an external-wallet handoff by the original hash, checking the exact reviewed transaction. */
export async function recoverCctpEthereum(rpc: NativeRpc, pending: CctpEthereumPending, reference: string): Promise<CctpEthereumPending> {
  if (!pending.external || pending.reference !== null || pending.acknowledged) throw new Error('This handoff does not require hash recovery.')
  const hash = transactionHash(reference)
  const value = await rpc.read('evm', 'eth_getTransactionByHash', [hash], result => result, true)
  if (value === null) throw new Error('The original wallet transaction is not visible yet.')
  const transaction = asObject(value)
  if (transactionHash(transaction.hash) !== hash) throw new Error('The recovered transaction hash changed.')
  checkTransaction(transaction, pending.review.payer, pending.review.to, pending.review.data, pending.review.nonce, pending.review)
  return Object.freeze({ ...pending, reference: hash, acknowledged: true })
}

/** Reconcile the original hash; finalized receive requires the exact Circle event and USDC mint. */
export async function observeCctpEthereum(input: { rpc: NativeRpc; pending: CctpEthereumPending }) {
  const { rpc, pending } = input
  if (!pending.reference) return { status: 'unknown' as const, pending }
  const proof = await finalizedReceipt(rpc, pending.reference)
  if (!proof) return { status: 'pending' as const, pending }
  const { review } = pending
  checkTransaction(proof.transaction, review.payer, review.to, review.data, review.nonce, review)
  if (proof.status === 0n) return { status: 'failed' as const, pending }
  await verifyCctpEthereumDeployment(rpc)
  if (review.phase === 'approval') {
    const rows = logsFor(proof.logs, CCTP_ETHEREUM_USDC, usdcAbi, 'Approval')
    const matches = rows.filter(({ args }) => sameAddress(args.owner, review.payer) && sameAddress(args.spender, CCTP_ETHEREUM_TOKEN_MESSENGER)
      && args.value === BigInt(review.intent.amountUnits))
    if (matches.length !== 1) throw new Error('The finalized transaction did not approve the exact reviewed amount.')
    return { status: 'finalized' as const, pending }
  }
  if (review.phase === 'burn') {
    const source = await readCctpEthereumBurn(review.intent, pending.reference, rpc)
    return { status: 'finalized' as const, pending, sourceMessage: source.sourceMessage }
  }
  if (!review.attestation || !review.sourceMessage) throw new Error('Missing original Circle message evidence.')
  validateCctpAttestation(review.intent, review.sourceMessage, review.attestation)
  const message = validateCctpV2Message(review.attestation.message, expectedMessage(review.intent))
  const received = logsFor(proof.logs, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'MessageReceived')
  const body = `0x${review.attestation.message.slice(2 + 148 * 2)}`.toLowerCase()
  const matching = received.filter(({ args }) => sameAddress(args.caller, review.payer) && args.sourceDomain === 5n
    && String(args.nonce).toLowerCase() === message.nonce && String(args.sender).toLowerCase() === message.sender
    && args.finalityThresholdExecuted === BigInt(message.finalityThresholdExecuted) && String(args.messageBody).toLowerCase() === body)
  const transfers = logsFor(proof.logs, CCTP_ETHEREUM_USDC, usdcAbi, 'Transfer').filter(({ args }) =>
    sameAddress(args.from, '0x0000000000000000000000000000000000000000') && sameAddress(args.to, review.intent.mintRecipient)
    && args.value === BigInt(review.attestation!.receiveUnits))
  const used = await callContract(rpc, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'usedNonces', [message.nonce], proof.blockNumber)
  if (matching.length !== 1 || transfers.length !== 1 || used[0] !== 1n) throw new Error('The finalized transaction does not prove the expected Circle nonce and USDC mint.')
  return { status: 'finalized' as const, pending }
}

/** Reconcile a permissionless direct relayer mint without assuming the selected wallet paid for it. */
export async function readCctpEthereumDestinationReceipt(
  rpc: NativeRpc, intent: CctpIntent, attestation: CctpAttestation, sourceMessage: string, reference: string,
) {
  assertCctpIntent(intent)
  if (intent.destinationNetwork !== 'ethereum') throw new Error('The destination is not Ethereum.')
  checkedSourceMessage(intent, sourceMessage)
  validateCctpAttestation(intent, sourceMessage, attestation)
  const message = validateCctpV2Message(attestation.message, expectedMessage(intent))
  const proof = await finalizedReceipt(rpc, reference)
  if (!proof || proof.status !== 1n) throw new Error('The Ethereum destination transaction is not finalized successfully.')
  await verifyCctpEthereumDeployment(rpc)
  await verifyHistoricalCctpEthereumCode(rpc, proof.blockNumber)
  verifyCctpAttestation(attestation.message, attestation.attestation, await attesterTrust(rpc, proof.blockNumber))
  const payer = getAddress(String(proof.transaction.from))
  const calldata = transmitterAbi.encodeFunctionData('receiveMessage', [attestation.message, attestation.attestation]).toLowerCase()
  checkTransaction(proof.transaction, payer, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, calldata)
  const body = `0x${attestation.message.slice(2 + 148 * 2)}`.toLowerCase()
  const received = logsFor(proof.logs, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'MessageReceived').filter(({ args }) =>
    sameAddress(args.caller, payer) && args.sourceDomain === 5n && String(args.nonce).toLowerCase() === message.nonce
    && String(args.sender).toLowerCase() === message.sender && args.finalityThresholdExecuted === BigInt(message.finalityThresholdExecuted)
    && String(args.messageBody).toLowerCase() === body)
  const transfers = logsFor(proof.logs, CCTP_ETHEREUM_USDC, usdcAbi, 'Transfer').filter(({ args }) =>
    sameAddress(args.from, '0x0000000000000000000000000000000000000000') && sameAddress(args.to, intent.mintRecipient)
    && args.value === BigInt(attestation.receiveUnits))
  const used = await callContract(rpc, CCTP_ETHEREUM_MESSAGE_TRANSMITTER, transmitterAbi, 'usedNonces', [message.nonce], proof.blockNumber)
  if (received.length !== 1 || transfers.length !== 1 || used[0] !== 1n) throw new Error('The finalized transaction does not prove the expected Circle nonce and USDC mint.')
  return { reference: transactionHash(reference), payer, caller: getAddress(received[0].args.caller), nonce: message.nonce,
    receiveUnits: attestation.receiveUnits, blockNumber: proof.blockNumber }
}
