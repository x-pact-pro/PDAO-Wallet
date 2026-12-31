FROM node:24.23.0-slim

ENV NODE_ENV=production
WORKDIR /app

COPY --chown=node:node dist ./dist
COPY --chown=node:node infra/gcp-shadow/web/server.mjs ./server.mjs

USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
