FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

COPY infra/gcp-shadow/source-snapshots/wallet-api/infra/gcp/wallet/package.json ./package.json
COPY infra/gcp-shadow/source-snapshots/wallet-api/infra/gcp/wallet/package-lock.json ./package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY --chown=node:node infra/gcp-shadow/source-snapshots/wallet-api/backend/wallet ./backend/wallet
COPY --chown=node:node infra/gcp-shadow/source-snapshots/wallet-api/backend/billing ./backend/billing
COPY --chown=node:node backend/wallet/handler.cjs ./backend/wallet/handler.cjs
COPY --chown=node:node backend/wallet/coinbaseConfig.cjs ./backend/wallet/coinbaseConfig.cjs
COPY --chown=node:node backend/wallet/coinbaseOAuth.cjs ./backend/wallet/coinbaseOAuth.cjs
COPY --chown=node:node backend/wallet/evmTradeRpc.cjs ./backend/wallet/evmTradeRpc.cjs
COPY --chown=node:node backend/wallet/pdaoSwapFeePolicy.cjs ./backend/wallet/pdaoSwapFeePolicy.cjs
COPY --chown=node:node backend/wallet/sprContract.cjs ./backend/wallet/sprContract.cjs
COPY --chown=node:node backend/wallet/sprGateway.cjs ./backend/wallet/sprGateway.cjs
COPY --chown=node:node backend/wallet/secretStore.cjs ./backend/wallet/secretStore.cjs
COPY --chown=node:node backend/wallet/evmMarket.cjs ./backend/wallet/evmMarket.cjs
COPY --chown=node:node backend/wallet/jupiterApi.cjs ./backend/wallet/jupiterApi.cjs
COPY --chown=node:node backend/wallet/jupiterRpc.cjs ./backend/wallet/jupiterRpc.cjs
COPY --chown=node:node backend/wallet/publicTradeRateLimit.cjs ./backend/wallet/publicTradeRateLimit.cjs
COPY --chown=node:node infra/gcp-shadow/source-snapshots/wallet-api/infra/gcp/wallet ./infra/gcp/wallet
COPY --chown=node:node infra/gcp-shadow/source-snapshots/wallet-api/infra/gcp/wallet-server.mjs ./infra/gcp/wallet-server.mjs
COPY --chown=node:node infra/gcp-shadow/ai/trusted-client-ip.mjs ./infra/gcp/trusted-client-ip.mjs
COPY --chown=node:node infra/gcp-shadow/wallet-api/wallet-cutover-probe.cjs ./infra/gcp/wallet-cutover-probe.cjs

USER node
EXPOSE 8080
CMD ["node", "infra/gcp/wallet-server.mjs"]
