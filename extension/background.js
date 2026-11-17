// Fail-closed EIP-1193 compatibility bridge.
// A separate, audited permission and local-signing subsystem must be connected
// before enabling eth_requestAccounts, eth_sendTransaction or signing methods.
const SUPPORTED = new Set(['eth_chainId', 'net_version']);
const CHAIN_ID = '0x2105'; // Base Mainnet (8453)
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request?.type !== 'PDAO_RPC') return;
  const url = sender.url || '';
  let origin;
  try { origin = new URL(url).origin; } catch { sendResponse({ error: { code: 4100, message: 'Untrusted sender' } }); return; }
  if (!/^https:\/\//.test(origin) && !/^http:\/\/localhost(?::\d+)?$/.test(origin)) {
    sendResponse({ error: { code: 4100, message: 'Secure origin required' } }); return;
  }
  if (request.origin !== origin) {
    sendResponse({ error: { code: 4100, message: 'Origin mismatch' } }); return;
  }
  if (request.method === 'eth_chainId') { sendResponse({ result: CHAIN_ID }); return; }
  if (request.method === 'net_version') { sendResponse({ result: '8453' }); return; }
  if (SUPPORTED.has(request.method)) { sendResponse({ error: { code: 4200, message: 'Unsupported method' } }); return; }
  sendResponse({ error: { code: 4100, message: 'PDAO Wallet connection/signing requires an approved local vault session; not yet enabled' } });
});