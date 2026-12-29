import Resolver from '@forge/resolver';
import { fetch } from '@forge/api';

const WALLET_URL = 'https://pdaowallet.com/';
const resolver = new Resolver();

resolver.define('checkWalletWebsite', async () => {
  const checkedAt = new Date().toISOString();

  try {
    const response = await fetch(WALLET_URL, {
      method: 'GET',
      headers: { accept: 'text/html' },
      signal: AbortSignal.timeout(5000),
    });

    return {
      state: response.ok ? 'reachable' : 'unavailable',
      httpStatus: response.status,
      checkedAt,
    };
  } catch {
    return {
      state: 'unavailable',
      httpStatus: null,
      checkedAt,
    };
  }
});

export const handler = resolver.getDefinitions();
