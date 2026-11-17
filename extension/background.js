// PDAO Wallet extension preview — fail closed until a wallet-scoped chain
// selection and origin-bound approval/session subsystem is available.
// Never claim a fixed Mainnet chain while no account is connected.
const SUPPORTED = new Set(['eth_chainId', 'net_version']);
const pendingByOrigin = new Map();
const MAX_PENDING_PER_ORIGIN = 8;
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request?.type !== 'PDAO_RPC') return;
  let origin;
  try {
    const senderUrl = new URL(sender.url || '');
    origin = senderUrl.origin;
    if (senderUrl.protocol !== 'https:' || origin === 'null')
      throw new Error('HTTPS required');
  } catch {
    sendResponse({ error: { code: 4100, message: 'Verified HTTPS sender required' } });
    return;
  }
  if (request.origin !== origin) {
    sendResponse({ error: { code: 4100, message: 'Origin mismatch' } });
    return;
  }
  if (typeof request.method !== 'string' || request.method.length > 80 ||
      typeof request.id !== 'string' || request.id.length > 100) {
    sendResponse({ error: { code: -32600, message: 'Malformed RPC request' } });
    return;
  }
  const now = Date.now();
  const state = pendingByOrigin.get(origin) || { count: 0, resetAt: now + 10000 };
  if (now > state.resetAt) { state.count = 0; state.resetAt = now + 10000; }
  if (++state.count > MAX_PENDING_PER_ORIGIN) {
    pendingByOrigin.set(origin, state);
    sendResponse({ error: { code: 4290, message: 'PDAO Wallet provider request rate exceeded' } });
    return;
  }
  pendingByOrigin.set(origin, state);
  if (pendingByOrigin.size > 512) pendingByOrigin.clear();
  if (SUPPORTED.has(request.method)) {
    sendResponse({ error: { code: 4900, message: 'No approved wallet session or selected chain. Connect through PDAO Wallet first.' } });
    return;
  }
  sendResponse({ error: { code: 4100, message: 'Wallet connection and signing require a reviewed origin-bound approval flow; unavailable in preview' } });
});
