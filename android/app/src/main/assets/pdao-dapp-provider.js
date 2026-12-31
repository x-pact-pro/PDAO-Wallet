(() => {
  'use strict';
  const bridge = window.pdaoDappBridge;
  if (!bridge || window.__pdaoDappProviderInstalled) return;
  Object.defineProperty(window, '__pdaoDappProviderInstalled', { value: true });

  const pending = new Map();
  const listeners = new Map();
  const solanaListeners = new Set();
  const legacySolanaListeners = new Map();
  const solanaAccounts = [];
  const MAX_SOLANA_TRANSACTION_BYTES = 16 * 1024;
  const MAX_SOLANA_MESSAGE_BYTES = 16 * 1024;
  let solanaConnectPromise = null;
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
        const wasConnected = solanaAccounts.length > 0;
        const account = makeSolanaAccount(message.result.address);
        solanaAccounts.splice(0, solanaAccounts.length, account);
        notifySolanaAccounts();
        if (!wasConnected) emitLegacySolana('connect', makeLegacyPublicKey(account));
      }
    } else if (operation.method === 'pdao_solana_disconnect') {
      clearSolanaAccount();
    }
    operation.resolve(message.result);
  }
  Object.defineProperty(window, '__pdaoWalletReceive', { value: receive, configurable: false, writable: false });
  bridge.onmessage = (event) => {
    try { receive(JSON.parse(event.data)); }
    catch (_) { /* Ignore malformed transport replies. */ }
  };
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
  function emitLegacySolana(name, value) {
    for (const listener of legacySolanaListeners.get(name) || []) {
      try { listener(value); } catch (_) { /* isolate page listeners */ }
    }
  }
  function clearSolanaAccount() {
    const wasConnected = solanaAccounts.length > 0;
    solanaAccounts.splice(0, solanaAccounts.length);
    notifySolanaAccounts();
    if (wasConnected) {
      emitLegacySolana('accountChanged', null);
      emitLegacySolana('disconnect');
    }
  }
  function connectSolanaAccount() {
    if (solanaAccounts[0]) return Promise.resolve(solanaAccounts[0]);
    if (solanaConnectPromise) return solanaConnectPromise;
    const attempt = request('pdao_solana_connect').then((result) => {
      if (!result || typeof result.address !== 'string') throw new Error('PDAO did not return a Solana account.');
      if (!solanaAccounts[0]) {
        const account = makeSolanaAccount(result.address);
        solanaAccounts.splice(0, solanaAccounts.length, account);
        notifySolanaAccounts();
      }
      return solanaAccounts[0];
    }).finally(() => {
      if (solanaConnectPromise === attempt) solanaConnectPromise = null;
    });
    solanaConnectPromise = attempt;
    return attempt;
  }
  function requireSolanaAccount(account) {
    if (!solanaAccounts.some((entry) => entry.address === account?.address)) {
      throw new Error('Connect this PDAO account to the website first.');
    }
  }
  function makeLegacyPublicKey(account) {
    const key = account.publicKey.slice();
    Object.defineProperties(key, {
      toBase58: { value: () => account.address },
      toString: { value: () => account.address },
      toJSON: { value: () => account.address },
      toBytes: { value: () => key.slice() },
      toBuffer: { value: () => key.slice() },
      equals: { value(other) {
        try {
          const otherBytes = other instanceof Uint8Array
            ? other
            : typeof other?.toBytes === 'function' ? other.toBytes() : null;
          return otherBytes instanceof Uint8Array && key.length === otherBytes.length &&
            key.every((value, index) => value === otherBytes[index]);
        } catch (_) { return false; }
      } },
    });
    return key;
  }
  async function serializeSolanaTransaction(transaction) {
    if (!transaction || typeof transaction.serialize !== 'function') {
      throw new Error('This website supplied an unsupported Solana transaction.');
    }
    let serialized;
    try {
      serialized = await transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
    } catch (error) {
      try { serialized = await transaction.serialize(); }
      catch (_) { throw error; }
    }
    const bytes = new Uint8Array(serialized);
    if (bytes.length === 0 || bytes.length > MAX_SOLANA_TRANSACTION_BYTES) {
      throw new Error('This Solana transaction is outside the supported size limit.');
    }
    return bytes;
  }
  function readShortVec(bytes) {
    let value = 0;
    let shift = 0;
    let offset = 0;
    while (offset < bytes.length && offset < 3) {
      const next = bytes[offset++];
      value |= (next & 0x7f) << shift;
      if ((next & 0x80) === 0) return { value, offset };
      shift += 7;
    }
    throw new Error('The website returned an invalid Solana transaction.');
  }
  function sameBytes(left, right) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
  }
  function applySignedSolanaTransaction(transaction, originalBytes, signedBytes) {
    const originalCount = readShortVec(originalBytes);
    const signedCount = readShortVec(signedBytes);
    if (originalCount.value < 1 || originalCount.value !== signedCount.value) {
      throw new Error('The signed transaction has an unexpected signer count.');
    }
    const signatureBytes = originalCount.value * 64;
    const signedMessageOffset = signedCount.offset + signatureBytes;
    if (signedBytes.length < signedMessageOffset) throw new Error('The signed transaction is incomplete.');
    const originalMessage = originalBytes.subarray(originalCount.offset + signatureBytes);
    const signedMessage = signedBytes.subarray(signedMessageOffset);
    if (!sameBytes(originalMessage, signedMessage)) throw new Error('The signed transaction changed the website transaction.');

    const signatures = transaction.signatures;
    if (!Array.isArray(signatures) || signatures.length !== originalCount.value) {
      throw new Error('This Solana transaction type cannot receive the signed result safely.');
    }
    for (let index = 0; index < signatures.length; index += 1) {
      const signature = signedBytes.slice(signedCount.offset + index * 64, signedCount.offset + (index + 1) * 64);
      if (signature.length !== 64) throw new Error('The signed transaction has an invalid signature.');
      if (signatures[index] && typeof signatures[index] === 'object' && 'signature' in signatures[index]) {
        signatures[index].signature = signature;
      } else {
        signatures[index] = signature;
      }
    }
    return transaction;
  }
  async function legacySignTransaction(transaction) {
    const account = solanaAccounts[0];
    requireSolanaAccount(account);
    const originalBytes = await serializeSolanaTransaction(transaction);
    const result = await request('pdao_solana_sign_transaction', [{
      account: account.address,
      transaction: encode64(originalBytes),
      chain: 'solana:mainnet',
    }]);
    if (!result || typeof result.signedTransaction !== 'string') throw new Error('PDAO did not return a signed Solana transaction.');
    const signedBytes = decode64(result.signedTransaction);
    return applySignedSolanaTransaction(transaction, originalBytes, signedBytes);
  }
  const legacySolanaProvider = {
    isPDAO: true,
    isPhantom: false,
    isSolflare: false,
    get isConnected() { return solanaAccounts.length > 0; },
    get publicKey() { return solanaAccounts[0] ? makeLegacyPublicKey(solanaAccounts[0]) : null; },
    async connect(options = {}) {
      if (solanaAccounts[0]) return { publicKey: makeLegacyPublicKey(solanaAccounts[0]) };
      if (options?.onlyIfTrusted) {
        throw Object.assign(new Error('PDAO Wallet has not approved this website.'), { code: 4100 });
      }
      const account = await connectSolanaAccount();
      return { publicKey: makeLegacyPublicKey(account) };
    },
    async disconnect() { clearSolanaAccount(); },
    async signMessage(message) {
      const account = solanaAccounts[0];
      requireSolanaAccount(account);
      if (!(message instanceof Uint8Array) || message.byteLength > MAX_SOLANA_MESSAGE_BYTES) {
        throw new Error('The website supplied an invalid or oversized message.');
      }
      const result = await request('pdao_solana_sign_message', [{ account: account.address, message: encode64(message) }]);
      const signature = decode64(result.signature);
      if (signature.length !== 64) throw new Error('PDAO returned an invalid Solana message signature.');
      return { signature, publicKey: makeLegacyPublicKey(account) };
    },
    signTransaction: legacySignTransaction,
    async signAllTransactions(transactions) {
      if (!Array.isArray(transactions) || transactions.length === 0 || transactions.length > 10) {
        throw new Error('PDAO can review between 1 and 10 transactions at a time.');
      }
      const signed = [];
      for (const transaction of transactions) signed.push(await legacySignTransaction(transaction));
      return signed;
    },
    async signAndSendTransaction(transaction) {
      const account = solanaAccounts[0];
      requireSolanaAccount(account);
      const bytes = await serializeSolanaTransaction(transaction);
      const result = await request('pdao_solana_sign_and_send_transaction', [{
        account: account.address,
        transaction: encode64(bytes),
        chain: 'solana:mainnet',
      }]);
      if (!result || typeof result.signature !== 'string') throw new Error('PDAO did not return a Solana transaction signature.');
      decode58(result.signature);
      return { signature: result.signature };
    },
    on(name, listener) {
      if (typeof listener !== 'function') return legacySolanaProvider;
      const group = legacySolanaListeners.get(name) || new Set();
      group.add(listener); legacySolanaListeners.set(name, group);
      return legacySolanaProvider;
    },
    removeListener(name, listener) { legacySolanaListeners.get(name)?.delete(listener); return legacySolanaProvider; },
    off(name, listener) { return legacySolanaProvider.removeListener(name, listener); },
  };
  window.pdaoSolana = legacySolanaProvider;
  if (!window.solana) {
    Object.defineProperty(window, 'solana', { value: legacySolanaProvider, configurable: true, writable: false });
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
        if (solanaAccounts.length) return { accounts: solanaAccounts.slice() };
        const account = await connectSolanaAccount();
        return { accounts: [account] };
      } },
      'standard:disconnect': { version: '1.0.0', async disconnect() {
        clearSolanaAccount();
      } },
      'standard:events': { version: '1.0.0', on(event, listener) {
        if (event !== 'change' || typeof listener !== 'function') return () => {};
        solanaListeners.add(listener);
        return () => solanaListeners.delete(listener);
      } },
      'solana:signMessage': { version: '1.1.0', async signMessage(...inputs) {
        return Promise.all(inputs.map(async (input) => {
          requireSolanaAccount(input.account);
          if (!(input.message instanceof Uint8Array) || input.message.byteLength > MAX_SOLANA_MESSAGE_BYTES) {
            throw new Error('The website supplied an invalid or oversized message.');
          }
          const result = await request('pdao_solana_sign_message', [{ account: input.account.address, message: encode64(input.message) }]);
          const signature = decode64(result.signature);
          if (signature.length !== 64) throw new Error('PDAO returned an invalid Solana message signature.');
          return { signedMessage: input.message, signature, signatureType: 'ed25519' };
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
