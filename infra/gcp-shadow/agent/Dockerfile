FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

COPY infra/gcp-shadow/agent/package.json ./package.json
COPY infra/gcp-shadow/agent/package-lock.json ./package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY --chown=node:node infra/gcp-shadow/agent/handler.cjs ./handler.cjs
COPY --chown=node:node infra/gcp-shadow/agent/server.mjs ./server.mjs

USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
