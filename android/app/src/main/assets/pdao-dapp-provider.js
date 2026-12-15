(() => {
  'use strict';
  const bridge = window.pdaoDappBridge;
  if (!bridge || window.__pdaoDappProviderInstalled) return;
  Object.defineProperty(window, '__pdaoDappProviderInstalled', { value: true });

  const pending = new Map();
  const listeners = new Map();
  const solanaListeners = new Set();
  const solanaAccounts = [];
  let evmAccounts = [];
  const supportedEvmChainIds = new Set(['0x1', '0x2105', '0xa4b1', '0x1237', '0x13b2']);
  let evmChainId = supportedEvmChainIds.has(window.__pdaoInitialEvmChainId)
    ? window.__pdaoInitialEvmChainId
    : '0x1';

  function emit(name, value) {
    for (const listener of listeners.get(name) || []) {
      try { listener(value); } catch (_) { /* isolate page listeners */ }
    }
  }
  function id() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  function encode64(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }
  function decode64(value) {
    const binary = atob(value);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  }
  function request(method, params = []) {
    if (typeof method !== 'string' || !Array.isArray(params)) {
      return Promise.reject(Object.assign(new Error('Invalid wallet request.'), { code: -32600 }));
    }
    const requestId = id();
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject, method });
      try { bridge.postMessage(JSON.stringify({ type: 'request', id: requestId, method, params })); }
      catch (error) { pending.delete(requestId); reject(error); }
    });
  }
  function receive(message) {
    if (!message || typeof message.id !== 'string') return;
    const operation = pending.get(message.id);
    if (!operation) return;
    pending.delete(message.id);
    if (message.error) {
      const error = Object.assign(new Error(String(message.error.message || 'The wallet request was rejected.')), message.error);
      operation.reject(error);
      return;
    }
    if (operation.method === 'eth_requestAccounts') {
      evmAccounts = Array.isArray(message.result) ? message.result : [];
      if (typeof message.chainId === 'string') evmChainId = message.chainId;
      emit('connect', { chainId: evmChainId });
      emit('accountsChanged', evmAccounts.slice());
    } else if (operation.method === 'wallet_switchEthereumChain') {
      if (typeof message.chainId === 'string') evmChainId = message.chainId;
      emit('chainChanged', evmChainId);
    } else if (operation.method === 'pdao_solana_connect') {
      if (message.result && typeof message.result.address === 'string') {
        const account = makeSolanaAccount(message.result.address);
        solanaAccounts.splice(0, solanaAccounts.length, account);
        notifySolanaAccounts();
      }
    } else if (operation.method === 'pdao_solana_disconnect') {
      solanaAccounts.splice(0, solanaAccounts.length);
      notifySolanaAccounts();
    }
    operation.resolve(message.result);
  }
  Object.defineProperty(window, '__pdaoWalletReceive', { value: receive, configurable: false, writable: false });
  Object.defineProperty(window, '__pdaoWalletSetChainId', {
    value(value) {
      if (typeof value !== 'string' || !supportedEvmChainIds.has(value) || value === evmChainId) return;
      evmChainId = value;
      emit('chainChanged', evmChainId);
    },
    configurable: false,
    writable: false,
  });

  const ethereum = {
    isPDAO: true,
    isPDAOWallet: true,
    isMetaMask: false,
    selectedAddress: null,
    chainId: evmChainId,
    providers: [],
    request({ method, params = [] } = {}) {
      if (method === 'eth_chainId') return Promise.resolve(evmChainId);
      if (method === 'net_version') return Promise.resolve(String(parseInt(evmChainId, 16)));
      if (method === 'eth_accounts') return Promise.resolve(evmAccounts.slice());
      if (method === 'eth_requestAccounts') return request(method, params);
      if (method === 'wallet_switchEthereumChain') return request(method, params);
      return request(method, params);
    },
    on(name, listener) {
      if (typeof listener !== 'function') return ethereum;
      const group = listeners.get(name) || new Set();
      group.add(listener); listeners.set(name, group);
      return ethereum;
    },
    removeListener(name, listener) { listeners.get(name)?.delete(listener); return ethereum; },
    off(name, listener) { return ethereum.removeListener(name, listener); },
    isConnected() { return true; },
  };
  Object.defineProperty(ethereum, 'chainId', { enumerable: true, get: () => evmChainId });
  Object.defineProperty(ethereum, 'selectedAddress', { enumerable: true, get: () => evmAccounts[0] || null });
  window.ethereum = ethereum;

  const providerInfo = Object.freeze({
    uuid: 'd40b4fa7-f3b2-4db9-a10c-8a5b16ea4e63',
    name: 'PDAO Wallet',
    icon: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"%3E%3Crect width="64" height="64" rx="14" fill="%23110e14"/%3E%3Cpath d="M16 49V15h19c10 0 16 5 16 14S45 44 35 44H27v5z" fill="%23e51d3e"/%3E%3Ccircle cx="34" cy="29" r="8" fill="%23110e14"/%3E%3C/svg%3E',
    rdns: 'com.pdaowallet',
  });
  const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: providerInfo, provider: ethereum } }));
  window.addEventListener('eip6963:requestProvider', announce);
  setTimeout(announce, 0);

  function makeSolanaAccount(address) {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    let number = 0n;
    for (const character of address) {
      const digit = alphabet.indexOf(character);
      if (digit < 0) throw new Error('Invalid Solana address returned by PDAO.');
      number = number * 58n + BigInt(digit);
    }
    const bytes = [];
    while (number > 0n) { bytes.unshift(Number(number & 255n)); number >>= 8n; }
    for (const character of address) { if (character !== '1') break; bytes.unshift(0); }
    if (bytes.length !== 32) throw new Error('Invalid Solana public key returned by PDAO.');
    return Object.freeze({ address, publicKey: new Uint8Array(bytes), chains: ['solana:mainnet'], features: ['solana:signMessage', 'solana:signTransaction', 'solana:signAndSendTransaction'] });
  }
  function notifySolanaAccounts() {
    const change = { accounts: solanaAccounts.slice() };
    for (const listener of solanaListeners) { try { listener(change); } catch (_) {} }
  }
  function requireSolanaAccount(account) {
    if (!solanaAccounts.some((entry) => entry.address === account?.address)) {
      throw new Error('Connect this PDAO account to the website first.');
    }
  }
  const wallet = Object.freeze({
    version: '1.0.0',
    name: 'PDAO Wallet',
    icon: providerInfo.icon,
    chains: ['solana:mainnet'],
    get accounts() { return solanaAccounts.slice(); },
    features: {
      'standard:connect': { version: '1.0.0', async connect(input = {}) {
        if (input.silent && !solanaAccounts.length) return { accounts: [] };
        const result = await request('pdao_solana_connect');
        if (!result || typeof result.address !== 'string') throw new Error('PDAO did not return a Solana account.');
        const account = makeSolanaAccount(result.address);
        solanaAccounts.splice(0, solanaAccounts.length, account);
        notifySolanaAccounts();
        return { accounts: [account] };
      } },
      'standard:disconnect': { version: '1.0.0', async disconnect() {
        solanaAccounts.splice(0, solanaAccounts.length);
        notifySolanaAccounts();
      } },
      'standard:events': { version: '1.0.0', on(event, listener) {
        if (event !== 'change' || typeof listener !== 'function') return () => {};
        solanaListeners.add(listener);
        return () => solanaListeners.delete(listener);
      } },
      'solana:signMessage': { version: '1.1.0', async signMessage(...inputs) {
        return Promise.all(inputs.map(async (input) => {
          requireSolanaAccount(input.account);
          const result = await request('pdao_solana_sign_message', [{ account: input.account.address, message: encode64(input.message) }]);
          return { signedMessage: input.message, signature: decode64(result.signature), signatureType: 'ed25519' };
        }));
      } },
      'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0], async signTransaction(...inputs) {
        return Promise.all(inputs.map(async (input) => {
          requireSolanaAccount(input.account);
          const result = await request('pdao_solana_sign_transaction', [{ account: input.account.address, transaction: encode64(input.transaction), chain: input.chain || 'solana:mainnet' }]);
          return { signedTransaction: decode64(result.signedTransaction) };
        }));
      } },
      'solana:signAndSendTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0], async signAndSendTransaction(...inputs) {
        return Promise.all(inputs.map(async (input) => {
          requireSolanaAccount(input.account);
          const result = await request('pdao_solana_sign_and_send_transaction', [{ account: input.account.address, transaction: encode64(input.transaction), chain: input.chain || 'solana:mainnet' }]);
          return { signature: decode58(result.signature) };
        }));
      } },
    },
  });
  function decode58(value) {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    let number = 0n;
    for (const character of value) {
      const digit = alphabet.indexOf(character);
      if (digit < 0) throw new Error('PDAO returned an invalid Solana signature.');
      number = number * 58n + BigInt(digit);
    }
    const bytes = [];
    while (number > 0n) { bytes.unshift(Number(number & 255n)); number >>= 8n; }
    for (const character of value) { if (character !== '1') break; bytes.unshift(0); }
    if (bytes.length !== 64) throw new Error('PDAO returned an invalid Solana signature.');
    return new Uint8Array(bytes);
  }
  const registerWallet = (register) => register(wallet);
  window.addEventListener('wallet-standard:app-ready', (event) => {
    const app = event?.detail;
    if (app && typeof app.register === 'function') app.register(wallet);
    else if (typeof app === 'function') registerWallet(app);
  });
  window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: registerWallet }));
})();
