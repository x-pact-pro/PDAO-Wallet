(() => {
  if (window.ethereum) return;
  const pending = new Map();
  let seq = 0;
  const provider = {
    isPDAOWallet: true,
    isConnected: () => false,
    request: ({ method, params } = {}) => new Promise((resolve, reject) => {
      if (typeof method !== 'string') return reject(new Error('Invalid RPC method'));
      const id = String(++seq) + ':' + crypto.randomUUID();
      const timeout = setTimeout(() => { pending.delete(id); reject(new Error('PDAO Wallet request timed out')); }, 60000);
      pending.set(id, { resolve, reject, timeout });
      window.postMessage({ source: 'pdao-inpage', id, method, params }, location.origin);
    }),
    on: () => provider,
    removeListener: () => provider,
  };
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || event.data?.source !== 'pdao-content') return;
    const { id, result, error } = event.data;
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timeout); pending.delete(id);
    if (error) entry.reject(Object.assign(new Error(error.message || 'Wallet request rejected'), { code: error.code || 4001 }));
    else entry.resolve(result);
  });
  Object.defineProperty(window, 'pdaoEthereum', { value: provider, configurable: false });
  window.dispatchEvent(new Event('pdao#initialized'));
})();