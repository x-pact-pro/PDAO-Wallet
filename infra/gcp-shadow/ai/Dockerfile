FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

COPY infra/gcp-shadow/source-snapshots/ai-api/infra/gcp/ai/package.json ./package.json
COPY infra/gcp-shadow/source-snapshots/ai-api/infra/gcp/ai/package-lock.json ./package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY --chown=node:node backend/ai ./backend/ai
COPY --chown=node:node infra/gcp-shadow/source-snapshots/ai-api/infra/gcp/gemini.mjs ./infra/gcp/gemini.mjs
COPY --chown=node:node infra/gcp-shadow/ai/ai-server.mjs ./infra/gcp/ai-server.mjs
COPY --chown=node:node infra/gcp-shadow/ai/trusted-client-ip.mjs ./infra/gcp/trusted-client-ip.mjs

USER node
EXPOSE 8080
CMD ["node", "infra/gcp/ai-server.mjs"]
