FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node infra/gcp-shadow/header-probe/server.mjs ./server.mjs
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
