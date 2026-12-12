import {
  CHAIN_CONFIG, createDappRpcRelay, createScopedApprovalQueue, isReadMethod, normalizeChainId, pageScope,
  parsePageRequest, scopeKey, validateNativeTransaction, validateRpcCall, validateSolanaMessageResult,
  validateSolanaSignedTransaction, validateSolanaWalletRequest, isSolanaAddress,
} from './dapp-protocol.mjs'

const walletApiOrigin = 'https://rhp4rjefsk.execute-api.us-east-1.amazonaws.com'
const relayReadRpc = createDappRpcRelay({
  apiOrigin: walletApiOrigin,
  async getToken() {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'PDAO_DAPP_GET_RPC_TOKEN' })
      return response?.ok === true ? response.token : undefined
    } catch { return undefined }
  },
})

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})
})

chrome.runtime.onStartup.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})
})

const sessions = new Map()
const solanaSessions = new Map()
const maxPending = 12
const pending = createScopedApprovalQueue(maxPending)
const approvalTimeouts = new Map()
const readInflight = new Map()
let approvalTabId
const requestTimeoutMs = 5 * 60_000

function providerError(code, message) { return { code, message } }
function respond(sendResponse, result) { try { sendResponse(result) } catch { /* The requesting document may have navigated. */ } }
function pageReply(sendResponse, result) { respond(sendResponse, { ok: true, result }) }
function pageFailure(sendResponse, code, message) { respond(sendResponse, { ok: false, error: providerError(code, message) }) }

function extensionPage(sender) {
  return sender?.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL('/'))
}

function notifyQueue() {
  void chrome.runtime.sendMessage({ type: 'PDAO_DAPP_QUEUE_UPDATED' }).catch(() => {})
}

function queueSnapshot() {
  return pending.values().map((item) => ({
    id: item.id,
    origin: item.scope.origin,
    method: item.request.method,
    params: item.request.params,
    kind: item.kind,
    chainId: item.chainId,
    chain: item.chain,
    account: item.account,
    createdAt: item.createdAt,
  })).sort((a, b) => a.createdAt - b.createdAt)
}

async function openApprovalTab() {
  if (approvalTabId !== undefined) {
    try {
      const tab = await chrome.tabs.get(approvalTabId)
      if (tab.id !== undefined && tab.url === `${chrome.runtime.getURL('index.html')}#dapp-approval`) return
    } catch { approvalTabId = undefined }
    approvalTabId = undefined
  }
  const tab = await chrome.tabs.create({ url: `${chrome.runtime.getURL('index.html')}#dapp-approval`, active: true })
  approvalTabId = tab.id
}

function clearPending(id) {
  const timer = approvalTimeouts.get(id)
  if (timer !== undefined) clearTimeout(timer)
  approvalTimeouts.delete(id)
  const item = pending.take(id)
  notifyQueue()
  return item
}

function rejectPending(item, code, message) {
  if (!item) return
  respond(item.sendResponse, { ok: false, error: providerError(code, message) })
}

async function enqueue(scope, request, sendResponse, details) {
  const key = scopeKey(scope)
  if (pending.size >= maxPending || pending.values().some((item) => scopeKey(item.scope) === key)) {
    pageFailure(sendResponse, -32002, 'A PDAO approval is already pending for this page.')
    return
  }
  const item = { id: crypto.randomUUID(), scope, request, sendResponse, createdAt: Date.now(), ...details }
  if (!pending.add(item)) {
    pageFailure(sendResponse, -32002, 'A PDAO approval is already pending for this page.')
    return
  }
  approvalTimeouts.set(item.id, setTimeout(() => {
    const expired = clearPending(item.id)
    rejectPending(expired, 4001, 'The PDAO approval request expired.')
  }, requestTimeoutMs))
  notifyQueue()
  try { await openApprovalTab() } catch {
    const failed = clearPending(item.id)
    rejectPending(failed, -32000, 'PDAO could not open the transaction approval screen.')
  }
}

function activeSession(scope) { return sessions.get(scopeKey(scope)) }

async function relayRpc(chainId, request) {
  return relayReadRpc(chainId, request)
}

async function handlePageRequest(message, sender, sendResponse) {
  const scope = pageScope(sender, chrome.runtime.id)
  if (!scope) return pageFailure(sendResponse, 4100, 'PDAO Wallet is unavailable in this frame or origin.')
  const request = parsePageRequest(message.request)
  if (!request) return pageFailure(sendResponse, -32600, 'PDAO received an invalid provider request.')
  const session = activeSession(scope)
  const chainId = session?.chainId ?? '0x1'
  if (request.method.startsWith('pdao_solana_')) {
    const solanaRequest = validateSolanaWalletRequest(request.method, request.params)
    if (!solanaRequest) return pageFailure(sendResponse, -32602, 'PDAO received an invalid Solana wallet request.')
    const key = scopeKey(scope)
    const solanaSession = solanaSessions.get(key)
    if (request.method === 'pdao_solana_connect') {
      if (solanaSession) return pageReply(sendResponse, { address: solanaSession.account })
      return enqueue(scope, solanaRequest, sendResponse, { kind: 'solana-connect', chain: 'solana:mainnet' })
    }
    if (request.method === 'pdao_solana_disconnect') {
      solanaSessions.delete(key)
      for (const queued of pending.values()) {
        if (scopeKey(queued.scope) !== key || !queued.kind.startsWith('solana-')) continue
        const cancelled = clearPending(queued.id)
        rejectPending(cancelled, 4900, 'The Solana connection was closed before approval.')
      }
      return pageReply(sendResponse, { disconnected: true })
    }
    if (!solanaSession) return pageFailure(sendResponse, 4100, 'Connect PDAO Wallet before requesting a Solana signature.')
    if (solanaRequest.params[0] !== solanaSession.account) {
      return pageFailure(sendResponse, 4100, 'The requested Solana account is not connected to this page.')
    }
    const kind = request.method === 'pdao_solana_sign_message' ? 'solana-message' : 'solana-transaction'
    return enqueue(scope, solanaRequest, sendResponse, { kind, account: solanaSession.account, chain: 'solana:mainnet' })
  }
  if (request.method === 'eth_chainId') {
    if (request.params.length) return pageFailure(sendResponse, -32602, 'eth_chainId does not accept parameters.')
    return pageReply(sendResponse, chainId)
  }
  if (request.method === 'net_version') {
    if (request.params.length) return pageFailure(sendResponse, -32602, 'net_version does not accept parameters.')
    return pageReply(sendResponse, String(CHAIN_CONFIG[chainId].id))
  }
  if (request.method === 'eth_accounts') {
    if (request.params.length) return pageFailure(sendResponse, -32602, 'eth_accounts does not accept parameters.')
    return pageReply(sendResponse, session ? [session.account] : [])
  }
  if (request.method === 'eth_requestAccounts') {
    if (request.params.length) return pageFailure(sendResponse, -32602, 'eth_requestAccounts does not accept parameters.')
    if (session) return pageReply(sendResponse, [session.account])
    return enqueue(scope, request, sendResponse, { kind: 'connect' })
  }
  if (request.method === 'eth_sendTransaction') {
    if (!session) return pageFailure(sendResponse, 4100, 'Connect PDAO Wallet before requesting a transaction.')
    const transaction = validateNativeTransaction(request.params, session.account, session.chainId)
    if (!transaction) return pageFailure(sendResponse, 4200, 'PDAO currently reviews native EVM transfers only. Contract calls and custom fee fields are not supported.')
    return enqueue(scope, Object.freeze({ method: request.method, params: [transaction] }), sendResponse, {
      kind: 'transaction', chainId: session.chainId, account: session.account,
    })
  }
  if (isReadMethod(request.method)) {
    if (!validateRpcCall(request.method, request.params)) return pageFailure(sendResponse, -32602, 'PDAO received invalid EVM read parameters.')
    const key = scopeKey(scope)
    const activeReads = readInflight.get(key) ?? 0
    if (activeReads >= 8) return pageFailure(sendResponse, -32005, 'Too many EVM read requests are pending for this tab.')
    readInflight.set(key, activeReads + 1)
    try { return pageReply(sendResponse, await relayRpc(chainId, request)) }
    catch (error) {
      const code = error && typeof error === 'object' && Number.isInteger(error.code) ? error.code : -32000
      const messageText = error && typeof error === 'object' && typeof error.message === 'string' ? error.message : 'The EVM read request failed.'
      return pageFailure(sendResponse, code, messageText)
    } finally {
      const remaining = (readInflight.get(key) ?? 1) - 1
      if (remaining > 0) readInflight.set(key, remaining)
      else readInflight.delete(key)
    }
  }
  pageFailure(sendResponse, 4200, 'This method is not supported by PDAO Wallet.')
}

function disconnectPage(sender) {
  const scope = pageScope(sender, chrome.runtime.id)
  if (!scope) return
  const key = scopeKey(scope)
  sessions.delete(key)
  solanaSessions.delete(key)
  for (const item of pending.cancelScope(scope)) {
    const timer = approvalTimeouts.get(item.id)
    if (timer !== undefined) clearTimeout(timer)
    approvalTimeouts.delete(item.id)
    rejectPending(item, 4900, 'The requesting page navigated or closed.')
  }
  notifyQueue()
}

function resolveFromExtension(message, sender, sendResponse) {
  if (!extensionPage(sender) || typeof message.id !== 'string') return respond(sendResponse, { ok: false })
  const item = pending.get(message.id)
  if (!item) return respond(sendResponse, { ok: false, error: 'This approval request has expired.' })
  if (message.action === 'reject') {
    const rejected = clearPending(item.id)
    rejectPending(rejected, 4001, 'The user rejected the PDAO Wallet request.')
    return respond(sendResponse, { ok: true })
  }
  if (item.kind === 'transaction' && message.action === 'uncertain' &&
      activeSession(item.scope)?.account === item.account && activeSession(item.scope)?.chainId === item.chainId) {
    const uncertain = clearPending(item.id)
    rejectPending(uncertain, -32000, 'Transaction submission is unconfirmed. Check its status in PDAO before retrying.')
    return respond(sendResponse, { ok: true })
  }
  if (item.kind === 'connect' && message.action === 'approve') {
    const chainId = normalizeChainId(message.chainId)
    const account = typeof message.account === 'string' && /^0x[0-9a-f]{40}$/i.test(message.account) ? message.account : undefined
    if (!chainId || !account) return respond(sendResponse, { ok: false, error: 'Select a supported network and EVM wallet.' })
    const approved = clearPending(item.id)
    sessions.set(scopeKey(item.scope), Object.freeze({ account, chainId, tabId: item.scope.tabId }))
    respond(approved.sendResponse, { ok: true, result: [account], chainId })
    return respond(sendResponse, { ok: true })
  }
  if (item.kind === 'solana-connect' && message.action === 'approve' && isSolanaAddress(message.account)) {
    const approved = clearPending(item.id)
    solanaSessions.set(scopeKey(item.scope), Object.freeze({ account: message.account, chain: 'solana:mainnet', tabId: item.scope.tabId }))
    respond(approved.sendResponse, { ok: true, result: { address: message.account } })
    return respond(sendResponse, { ok: true })
  }
  if (item.kind === 'solana-message' && message.action === 'approve' &&
      validateSolanaMessageResult(message.result, item.request.params[1]) &&
      solanaSessions.get(scopeKey(item.scope))?.account === item.account) {
    const approved = clearPending(item.id)
    respond(approved.sendResponse, { ok: true, result: message.result })
    return respond(sendResponse, { ok: true })
  }
  if (item.kind === 'solana-transaction' && message.action === 'approve' &&
      validateSolanaSignedTransaction(message.result, item.request.params[2]) &&
      solanaSessions.get(scopeKey(item.scope))?.account === item.account) {
    const approved = clearPending(item.id)
    respond(approved.sendResponse, { ok: true, result: { signedTransaction: message.result } })
    return respond(sendResponse, { ok: true })
  }
  if (item.kind === 'transaction' && message.action === 'approve' &&
      typeof message.result === 'string' && /^0x[0-9a-f]{64}$/i.test(message.result) &&
      activeSession(item.scope)?.account === item.account && activeSession(item.scope)?.chainId === item.chainId) {
    const approved = clearPending(item.id)
    respond(approved.sendResponse, { ok: true, result: message.result })
    return respond(sendResponse, { ok: true })
  }
  respond(sendResponse, { ok: false, error: 'The approval did not match this request.' })
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return
  if (message.type === 'PDAO_DAPP_PAGE_REQUEST') {
    void handlePageRequest(message, sender, sendResponse)
    return true
  }
  if (message.type === 'PDAO_DAPP_PAGE_DISCONNECT') {
    disconnectPage(sender)
    sendResponse({ ok: true })
    return
  }
  if (message.type === 'PDAO_DAPP_GET_QUEUE' && extensionPage(sender)) {
    sendResponse({ ok: true, items: queueSnapshot() })
    return
  }
  if (message.type === 'PDAO_DAPP_DECIDE') {
    resolveFromExtension(message, sender, sendResponse)
    return
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [key, session] of sessions) if (session.tabId === tabId) sessions.delete(key)
  for (const [key, session] of solanaSessions) if (session.tabId === tabId) solanaSessions.delete(key)
  for (const item of pending.cancelTab(tabId)) {
    const timer = approvalTimeouts.get(item.id)
    if (timer !== undefined) clearTimeout(timer)
    approvalTimeouts.delete(item.id)
    rejectPending(item, 4900, 'The requesting tab was closed.')
  }
  notifyQueue()
  if (approvalTabId === tabId) approvalTabId = undefined
})
