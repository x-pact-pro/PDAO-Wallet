import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { PublicKey, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from '@solana/web3.js'

const source = readFileSync(new URL('../android/app/src/main/assets/pdao-dapp-provider.js', import.meta.url), 'utf8')
const messages = []
const windowEvents = []
const windowListeners = new Map()
const walletEvents = []
class CustomEventMock {
  constructor(type, options = {}) { this.type = type; this.detail = options.detail }
}
const bridge = { postMessage(value) { messages.push(JSON.parse(value)) } }
const windowMock = {
  pdaoDappBridge: bridge,
  __pdaoInitialEvmChainId: '0x2105',
  addEventListener(type, listener) {
    const listeners = windowListeners.get(type) ?? new Set()
    listeners.add(listener)
    windowListeners.set(type, listeners)
  },
  dispatchEvent(event) {
    windowEvents.push(event)
    for (const listener of windowListeners.get(event.type) ?? []) listener(event)
    return true
  },
}
const context = {
  window: windowMock,
  CustomEvent: CustomEventMock,
  Uint8Array,
  BigInt,
  Object,
  Map,
  Set,
  Promise,
  Error,
  String,
  crypto: { getRandomValues(bytes) { bytes.fill(7); return bytes } },
  btoa: value => Buffer.from(value, 'binary').toString('base64'),
  atob: value => Buffer.from(value, 'base64').toString('binary'),
  setTimeout(callback) { callback(); return 0 },
}
runInNewContext(source, context, { filename: 'pdao-dapp-provider.js' })

function latestRequest(method) {
  const message = messages.at(-1)
  assert.equal(message?.type, 'request')
  assert.equal(message?.method, method)
  return message
}
function respond(message, result, extra = {}) {
  windowMock.__pdaoWalletReceive({ id: message.id, result, ...extra })
}

assert.equal(windowMock.ethereum.isPDAO, true)
assert.equal(windowMock.ethereum.isMetaMask, false)
assert.equal(windowMock.ethereum.chainId, '0x2105')
assert.equal(await windowMock.ethereum.request({ method: 'eth_chainId' }), '0x2105')
assert.equal(windowEvents.some(event => event.type === 'eip6963:announceProvider'), true)

const accountsChanged = []
windowMock.ethereum.on('accountsChanged', accounts => accountsChanged.push(accounts))
const connectEvm = windowMock.ethereum.request({ method: 'eth_requestAccounts' })
const evmRequest = latestRequest('eth_requestAccounts')
respond(evmRequest, ['0x1111111111111111111111111111111111111111'], { chainId: '0x2105' })
assert.deepEqual(await connectEvm, ['0x1111111111111111111111111111111111111111'])
assert.equal(windowMock.ethereum.chainId, '0x2105')
assert.deepEqual(Array.from(accountsChanged.at(-1)), ['0x1111111111111111111111111111111111111111'])
assert.equal(await windowMock.ethereum.request({ method: 'eth_chainId' }), '0x2105')

const rejectedSwitch = windowMock.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] })
const rejectedSwitchRequest = latestRequest('wallet_switchEthereumChain')
respond(rejectedSwitchRequest, undefined, { error: { code: 4001, message: 'Rejected' } })
await assert.rejects(rejectedSwitch, /Rejected/)
assert.equal(windowMock.ethereum.chainId, '0x2105')

const switchChain = windowMock.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] })
const switchRequest = latestRequest('wallet_switchEthereumChain')
respond(switchRequest, null, { chainId: '0x1' })
await switchChain
assert.equal(windowMock.ethereum.chainId, '0x1')
const chainChanges = []
windowMock.ethereum.on('chainChanged', value => chainChanges.push(value))
windowMock.__pdaoWalletSetChainId('0xa4b1')
assert.equal(windowMock.ethereum.chainId, '0xa4b1')
assert.deepEqual(chainChanges, ['0xa4b1'])
windowMock.__pdaoWalletSetChainId('0x5')
assert.equal(windowMock.ethereum.chainId, '0xa4b1')

const typedSignature = windowMock.ethereum.request({ method: 'eth_signTypedData_v4', params: [
  '0x1111111111111111111111111111111111111111', JSON.stringify({ primaryType: 'Permit' }),
] })
const typedRequest = latestRequest('eth_signTypedData_v4')
respond(typedRequest, '0x1234')
assert.equal(await typedSignature, '0x1234')

const registerEvent = windowEvents.find(event => event.type === 'wallet-standard:register-wallet')
assert.equal(typeof registerEvent?.detail, 'function')
registerEvent.detail(wallet => walletEvents.push(wallet))
const wallet = walletEvents[0]
assert.equal(wallet?.name, 'PDAO Wallet')
assert.equal(wallet?.chains.includes('solana:mainnet'), true)
const appReadyWallets = []
windowMock.dispatchEvent(new CustomEventMock('wallet-standard:app-ready', {
  detail: { register(candidate) { appReadyWallets.push(candidate) } },
}))
assert.equal(appReadyWallets[0], wallet)

let changeEvent
wallet.features['standard:events'].on('change', value => { changeEvent = value })
const legacySolana = windowMock.solana
assert.equal(legacySolana, windowMock.pdaoSolana)
assert.equal(legacySolana.isPDAO, true)
assert.equal(legacySolana.isPhantom, false)
assert.equal(legacySolana.isSolflare, false)
await assert.rejects(legacySolana.connect({ onlyIfTrusted: true }), error => error.code === 4100)
const legacyEvents = []
legacySolana.on('connect', key => legacyEvents.push(['connect', key.toBase58()]))
legacySolana.on('accountChanged', key => legacyEvents.push(['accountChanged', key?.toBase58() ?? null]))
legacySolana.on('disconnect', () => legacyEvents.push(['disconnect']))
const requestsBeforeConnect = messages.length
const legacyConnect = legacySolana.connect()
const simultaneousWalletStandardConnect = wallet.features['standard:connect'].connect()
assert.equal(messages.length, requestsBeforeConnect + 1)
const legacyConnectRequest = latestRequest('pdao_solana_connect')
respond(legacyConnectRequest, { address: '11111111111111111111111111111111' })
const [legacyConnected, simultaneousStandardAccount] = await Promise.all([legacyConnect, simultaneousWalletStandardConnect])
assert.equal(legacySolana.isConnected, true)
assert.equal(legacySolana.publicKey.toBase58(), legacyConnected.publicKey.toBase58())
assert.equal(new PublicKey(legacySolana.publicKey).toBase58(), '11111111111111111111111111111111')
assert.equal(simultaneousStandardAccount.accounts[0].address, legacyConnected.publicKey.toBase58())
assert.deepEqual(legacyEvents, [['connect', '11111111111111111111111111111111']])

const connectSolana = wallet.features['standard:connect'].connect()
const solanaResult = await connectSolana
const account = solanaResult.accounts[0]
assert.equal(account.address, '11111111111111111111111111111111')
assert.deepEqual(Array.from(changeEvent.accounts, value => value.address), [account.address])

const messageToSign = new Uint8Array([80, 68, 65, 79])
const legacyMessage = legacySolana.signMessage(messageToSign)
const legacyMessageRequest = latestRequest('pdao_solana_sign_message')
assert.equal(legacyMessageRequest.params[0].account, account.address)
assert.equal(legacyMessageRequest.params[0].message, Buffer.from(messageToSign).toString('base64'))
const messageSignature = new Uint8Array(64).fill(6)
respond(legacyMessageRequest, { signature: Buffer.from(messageSignature).toString('base64') })
const legacyMessageResult = await legacyMessage
assert.deepEqual(Array.from(legacyMessageResult.signature), Array.from(messageSignature))
assert.equal(legacyMessageResult.publicKey.toBase58(), account.address)

const legacyMessageCount = messages.length
await assert.rejects(legacySolana.signMessage(new Uint8Array(16_385)), /oversized message/)
assert.equal(messages.length, legacyMessageCount, 'Oversized legacy messages must not reach the wallet bridge')
const legacyBoundaryMessage = new Uint8Array(16_384).fill(9)
const legacyBoundarySign = legacySolana.signMessage(legacyBoundaryMessage)
const legacyBoundaryRequest = latestRequest('pdao_solana_sign_message')
assert.equal(Buffer.from(legacyBoundaryRequest.params[0].message, 'base64').byteLength, 16_384)
respond(legacyBoundaryRequest, { signature: Buffer.from(new Uint8Array(64).fill(7)).toString('base64') })
assert.equal((await legacyBoundarySign).signature.length, 64)

const standardMessageCount = messages.length
await assert.rejects(wallet.features['solana:signMessage'].signMessage({ account, message: new Uint8Array(16_385) }), /oversized message/)
assert.equal(messages.length, standardMessageCount, 'Oversized standard messages must not reach the wallet bridge')
const standardBoundaryMessage = new Uint8Array(16_384).fill(8)
const standardBoundarySign = wallet.features['solana:signMessage'].signMessage({ account, message: standardBoundaryMessage })
const standardBoundaryRequest = latestRequest('pdao_solana_sign_message')
assert.equal(Buffer.from(standardBoundaryRequest.params[0].message, 'base64').byteLength, 16_384)
respond(standardBoundaryRequest, { signature: Buffer.from(new Uint8Array(64).fill(5)).toString('base64') })
assert.equal((await standardBoundarySign)[0].signature.length, 64)

function legacyTransaction(message) {
  const signatures = [{ signature: null, publicKey: legacySolana.publicKey }]
  return {
    signatures,
    serialize() { return new Uint8Array([1, ...new Uint8Array(64), ...message]) },
  }
}
function signedBytes(message, fill) {
  return new Uint8Array([1, ...new Uint8Array(64).fill(fill), ...message])
}

const legacyTx = legacyTransaction([9, 8, 7])
const legacySign = legacySolana.signTransaction(legacyTx)
await new Promise(resolve => setImmediate(resolve))
const legacySignRequest = latestRequest('pdao_solana_sign_transaction')
assert.equal(legacySignRequest.params[0].account, account.address)
assert.equal(legacySignRequest.params[0].chain, 'solana:mainnet')
assert.equal(legacySignRequest.params[0].transaction, Buffer.from(legacyTx.serialize()).toString('base64'))
respond(legacySignRequest, { signedTransaction: Buffer.from(signedBytes([9, 8, 7], 3)).toString('base64') })
assert.equal(await legacySign, legacyTx)
assert.deepEqual(Array.from(legacyTx.signatures[0].signature), Array.from(new Uint8Array(64).fill(3)))

const payer = new PublicKey(legacySolana.publicKey)
const recipient = new PublicKey(new Uint8Array(32).fill(2))
const realTransaction = new Transaction().add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: recipient, lamports: 1 }))
realTransaction.feePayer = payer
realTransaction.recentBlockhash = '11111111111111111111111111111111'
const realTransactionBytes = new Uint8Array(await realTransaction.serialize({ requireAllSignatures: false, verifySignatures: false }))
const realTransactionSign = legacySolana.signTransaction(realTransaction)
await new Promise(resolve => setImmediate(resolve))
const realTransactionRequest = latestRequest('pdao_solana_sign_transaction')
assert.deepEqual(Array.from(Buffer.from(realTransactionRequest.params[0].transaction, 'base64')), Array.from(realTransactionBytes))
const realSignedBytes = realTransactionBytes.slice()
realSignedBytes.fill(7, 1, 65)
respond(realTransactionRequest, { signedTransaction: Buffer.from(realSignedBytes).toString('base64') })
assert.equal(await realTransactionSign, realTransaction)
assert.deepEqual(Array.from(await realTransaction.serialize({ requireAllSignatures: false, verifySignatures: false })), Array.from(realSignedBytes))

const versionedMessage = new TransactionMessage({
  payerKey: payer,
  recentBlockhash: '11111111111111111111111111111111',
  instructions: [SystemProgram.transfer({ fromPubkey: payer, toPubkey: recipient, lamports: 1 })],
}).compileToV0Message()
const versionedTransaction = new VersionedTransaction(versionedMessage)
const versionedSign = legacySolana.signTransaction(versionedTransaction)
await new Promise(resolve => setImmediate(resolve))
const versionedRequest = latestRequest('pdao_solana_sign_transaction')
const versionedSignedBytes = Uint8Array.from(Buffer.from(versionedRequest.params[0].transaction, 'base64'))
versionedSignedBytes.fill(8, 1, 65)
respond(versionedRequest, { signedTransaction: Buffer.from(versionedSignedBytes).toString('base64') })
assert.equal(await versionedSign, versionedTransaction)
assert.deepEqual(Array.from(versionedTransaction.serialize()), Array.from(versionedSignedBytes))

const tamperedTx = legacyTransaction([1, 2, 3])
const tamperedSign = legacySolana.signTransaction(tamperedTx)
await new Promise(resolve => setImmediate(resolve))
const tamperedRequest = latestRequest('pdao_solana_sign_transaction')
respond(tamperedRequest, { signedTransaction: Buffer.from(signedBytes([1, 2, 4], 2)).toString('base64') })
await assert.rejects(tamperedSign, /changed the website transaction/)
assert.equal(tamperedTx.signatures[0].signature, null)

const batchA = legacyTransaction([4, 5])
const batchB = legacyTransaction([6, 7])
const signAll = legacySolana.signAllTransactions([batchA, batchB])
await new Promise(resolve => setImmediate(resolve))
const batchRequestA = latestRequest('pdao_solana_sign_transaction')
respond(batchRequestA, { signedTransaction: Buffer.from(signedBytes([4, 5], 4)).toString('base64') })
await new Promise(resolve => setImmediate(resolve))
const batchRequestB = latestRequest('pdao_solana_sign_transaction')
assert.equal(batchRequestB.params[0].transaction, Buffer.from(batchB.serialize()).toString('base64'))
respond(batchRequestB, { signedTransaction: Buffer.from(signedBytes([6, 7], 5)).toString('base64') })
const signedBatch = await signAll
assert.equal(signedBatch[0], batchA)
assert.equal(signedBatch[1], batchB)
await assert.rejects(legacySolana.signAllTransactions(new Array(11).fill(legacyTransaction([0]))), /between 1 and 10/)

const legacySend = legacySolana.signAndSendTransaction(legacyTransaction([2, 3]))
await new Promise(resolve => setImmediate(resolve))
const legacySendRequest = latestRequest('pdao_solana_sign_and_send_transaction')
assert.equal(legacySendRequest.params[0].account, account.address)
respond(legacySendRequest, { signature: '1'.repeat(64) })
assert.equal((await legacySend).signature, '1'.repeat(64))

const signAndSend = wallet.features['solana:signAndSendTransaction'].signAndSendTransaction({
  account, transaction: new Uint8Array([1, 2, 3]),
})
const solanaSendRequest = latestRequest('pdao_solana_sign_and_send_transaction')
assert.equal(solanaSendRequest.params[0].chain, 'solana:mainnet')
respond(solanaSendRequest, { signature: '1'.repeat(64) })
const sendResult = await signAndSend
assert.equal(sendResult[0].signature.length, 64)

const walletDisconnect = wallet.features['standard:disconnect'].disconnect()
await walletDisconnect
assert.deepEqual(Array.from(changeEvent.accounts), [])
assert.equal(legacySolana.isConnected, false)
assert.deepEqual(legacyEvents.slice(-2), [['accountChanged', null], ['disconnect']])
console.log('PDAO EIP-1193, EIP-6963, Solana Wallet Standard, and legacy Solana provider bridge checks passed.')
