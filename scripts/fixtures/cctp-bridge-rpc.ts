/** Stdio-only RPC and Iris peer for the production UI replay. All state is local to this process. */
import { createInterface } from 'node:readline'
import { concat, getBytes, hexlify, keccak256, Transaction } from 'ethers'
import type { Interface } from 'ethers'
import { VersionedTransaction } from '@solana/web3.js'
import bs58 from 'bs58'
import {
  CCTP_ETHEREUM_MESSAGE_TRANSMITTER as transmitter, CCTP_ETHEREUM_TOKEN_MESSENGER as messenger,
  CCTP_ETHEREUM_USDC as usdc, CCTP_UNRESTRICTED_CALLER, parseCctpV2Message,
} from '../../src/lib/cctpEthereum'
import {
  fixtureAttesters, fixtureUsdcAbi, fixtureMessengerAbi, fixtureTransmitterAbi, fixtureSolanaMessengerWord,
  makeCctpEthereumFixture,
} from '../../src/lib/__fixtures__/cctpEthereumFixture'
import { edOwner, ethOwner, fixtureMessage, fixtureTerms, makeSolanaFixture } from './cctp-solana-rpc'

let ethereum = makeCctpEthereumFixture()
let solana = makeSolanaFixture()
let sourceReference = ''
let offline = false
let irisReads = 0
let direction: 'ethereum' | 'solana' = 'ethereum'

function log(abi: Interface, event: string, values: unknown[], address: string) {
  return { address, ...abi.encodeEventLog(abi.getEvent(event)!, values), removed: false }
}

function finalizeEthereum(hash: string, wire: string) {
  const tx = Transaction.from(wire)
  if (tx.from?.toLowerCase() !== ethOwner.toLowerCase()) throw new Error('Unexpected fixture account.')
  const intent = fixtureTerms(direction === 'solana')
  const amount = BigInt(intent.amountUnits)
  if (tx.to?.toLowerCase() === usdc.toLowerCase()) {
    ethereum.state.allowance = amount
    ethereum.finalize(hash, [log(fixtureUsdcAbi, 'Approval', [ethOwner, messenger, amount], usdc)])
  } else if (tx.to?.toLowerCase() === messenger.toLowerCase()) {
    const source = fixtureMessage(false, false)
    const burn = parseCctpV2Message(source)
    sourceReference = hash
    ethereum.finalize(hash, [
      log(fixtureTransmitterAbi, 'MessageSent', [source], transmitter),
      log(fixtureMessengerAbi, 'DepositForBurn', [usdc, amount, ethOwner, burn.mintRecipient, 5, fixtureSolanaMessengerWord,
        CCTP_UNRESTRICTED_CALLER, BigInt(intent.maxFeeUnits), 2000, '0x'], messenger),
    ])
  } else if (tx.to?.toLowerCase() === transmitter.toLowerCase()) {
    const msg = fixtureMessage(true, true)
    const burn = parseCctpV2Message(msg)
    ethereum.state.used = true
    ethereum.finalize(hash, [
      log(fixtureTransmitterAbi, 'MessageReceived', [ethOwner, 5, burn.nonce, burn.sender, 2000, `0x${msg.slice(2 + 148 * 2)}`], transmitter),
      log(fixtureUsdcAbi, 'Transfer', ['0x' + '00'.repeat(20), ethOwner, amount - BigInt(burn.feeExecuted)], usdc),
    ])
  } else throw new Error('Unexpected fixture transaction target.')
  ethereum.state.nonce++
}

async function reply(input: { command?: string; direction?: 'ethereum' | 'solana'; route?: string; body?: Record<string, unknown> }) {
  if (input.command === 'reset') {
    direction = input.direction!
    ethereum = makeCctpEthereumFixture()
    solana = makeSolanaFixture()
    solana.state.creditReady = true
    sourceReference = ''; offline = false; irisReads = 0
    return { edOwner, ethOwner }
  }
  if (input.command === 'offline' || input.command === 'online') { offline = input.command === 'offline'; return { ok: true } }
  if (input.command === 'destination-funded' || input.command === 'destination-unfunded') {
    const funded = input.command === 'destination-funded'
    if (direction === 'ethereum') solana.state.sol = funded ? 1000000 : 0
    else ethereum.state.ethBalance = funded ? 10n ** 18n : 0n
    return { ok: true }
  }
  if (input.command === 'stats') return { ethereumTransactions: ethereum.state.transactions.size, solanaTransactions: solana.sends.length, irisReads }
  if (input.route?.startsWith('/v2/burn/')) return [{ finalityThreshold: 2000, minimumFee: 0.1 }]
  if (input.route?.startsWith('/v2/messages/')) {
    if (offline) throw new Error('The fixture disconnected Iris.')
    irisReads++
    if (!sourceReference || !input.route.endsWith(encodeURIComponent(sourceReference))) return { messages: [] }
    const isSolana = direction === 'solana'
    const message = fixtureMessage(isSolana, true)
    const attestation = hexlify(concat(fixtureAttesters.map(w => w.signingKey.sign(keccak256(message)).serialized)))
    return { messages: [{ cctpVersion: 2, status: 'complete', eventNonce: hexlify(getBytes(message).slice(12, 44)), message, attestation }] }
  }
  const body = input.body!
  const init = { body: JSON.stringify(body), method: 'POST' }
  const method = String(body.method)
  if (method.startsWith('eth_')) {
    const result = await (await ethereum.request('https://fixture.invalid', init)).json()
    if (method === 'eth_sendRawTransaction' && result.result) finalizeEthereum(result.result, (body.params as string[])[0])
    return result
  }
  const result = await (await solana.fetcher('https://fixture.invalid', init)).json()
  if (method === 'sendTransaction' && result.result) {
    const tx = VersionedTransaction.deserialize(Buffer.from((body.params as string[])[0], 'base64'))
    if (tx.version === 'legacy') sourceReference = bs58.encode(tx.signatures[0])
    else solana.state.used = true
  }
  return result
}

console.log(JSON.stringify({ ready: true }))
for await (const line of createInterface({ input: process.stdin })) {
  try { console.log(JSON.stringify(await reply(JSON.parse(line)))) }
  catch (error) { console.log(JSON.stringify({ fixtureError: error instanceof Error ? error.message : 'Fixture error' })) }
}
