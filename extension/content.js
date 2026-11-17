// This bridge transports messages only. It has no access to seed phrases or wallet keys.
const script = document.createElement('script');
script.src = chrome.runtime.getURL('inpage.js');
script.onload = () => script.remove();
(document.head || document.documentElement).appendChild(script);
window.addEventListener('message', async (event) => {
  if (event.source !== window || event.origin !== location.origin || event.data?.source !== 'pdao-inpage') return;
  const { id, method, params } = event.data;
  if (typeof id !== 'string' || typeof method !== 'string' || id.length > 100) return;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'PDAO_RPC', id, method, params, origin: location.origin });
    window.postMessage({ source: 'pdao-content', id, ...(response || { error: { code: 4900, message: 'Wallet unavailable' } }) }, location.origin);
  } catch {
    window.postMessage({ source: 'pdao-content', id, error: { code: 4900, message: 'Wallet connection unavailable' } }, location.origin);
  }
});