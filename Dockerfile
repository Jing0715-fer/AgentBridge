# AgentBridge v4.7.0 Production Multi-Stage Dockerfile (Node 22 LTS, non-root)
FROM node:22-slim AS builder

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.base.json tsconfig.server.json tsconfig.web.json vite.config.ts ./
COPY src ./src
COPY bridge-cli.mjs bridge-worker.mjs mcp-server.mjs server.js ./
RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runner

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -r agentbridge \
  && useradd -r -g agentbridge -m -d /home/agentbridge agentbridge

WORKDIR /app
COPY --from=builder --chown=agentbridge:agentbridge /app/package.json ./package.json
COPY --from=builder --chown=agentbridge:agentbridge /app/node_modules ./node_modules
COPY --from=builder --chown=agentbridge:agentbridge /app/dist ./dist
COPY --from=builder --chown=agentbridge:agentbridge /app/bridge-cli.mjs ./bridge-cli.mjs
COPY --from=builder --chown=agentbridge:agentbridge /app/bridge-worker.mjs ./bridge-worker.mjs
COPY --from=builder --chown=agentbridge:agentbridge /app/mcp-server.mjs ./mcp-server.mjs
COPY --from=builder --chown=agentbridge:agentbridge /app/server.js ./server.js

RUN mkdir -p /app/data && chown -R agentbridge:agentbridge /app/data

USER agentbridge

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3880 \
    AGENT_BRIDGE_DATA_DIR=/app/data

EXPOSE 3880
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3880)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/index.js"]
