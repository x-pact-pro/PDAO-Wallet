FROM node:24.23.0-slim

ENV NODE_ENV=production
WORKDIR /app/services/agent-exchange

COPY services/agent-exchange/package.json ./package.json
COPY services/agent-exchange/package-lock.json ./package-lock.json
COPY services/agent-exchange/vendor ./vendor
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY --chown=node:node services/agent-exchange/src ./src
COPY --chown=node:node services/agent-exchange/assets ./assets
COPY --chown=node:node infra/gcp-shadow/agent-exchange/server.mjs /app/infra/gcp-shadow/agent-exchange/server.mjs

USER node
EXPOSE 8080
WORKDIR /app
CMD ["node", "infra/gcp-shadow/agent-exchange/server.mjs"]
