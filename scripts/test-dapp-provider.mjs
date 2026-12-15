import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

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
const connectSolana = wallet.features['standard:connect'].connect()
const solanaConnectRequest = latestRequest('pdao_solana_connect')
respond(solanaConnectRequest, { address: '11111111111111111111111111111111' })
const solanaResult = await connectSolana
const account = solanaResult.accounts[0]
assert.equal(account.address, '11111111111111111111111111111111')
assert.deepEqual(Array.from(changeEvent.accounts, value => value.address), [account.address])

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
console.log('PDAO EIP-1193, EIP-6963, and Solana Wallet Standard bridge checks passed.')
