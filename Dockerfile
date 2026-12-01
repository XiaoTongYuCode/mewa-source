# syntax=docker/dockerfile:1

# Caddy listens on unprivileged ports inside its container.
FROM caddy:2-alpine AS proxy
RUN setcap -r /usr/bin/caddy && mkdir -p /data /config && chown -R 1000:1000 /data /config
USER 1000:1000

FROM node:25-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts index.html admin.html invitation-types.ts account-identity.ts ./
COPY src ./src
COPY server ./server
COPY api ./api
COPY scripts/build-state-worker.mjs ./scripts/build-state-worker.mjs
COPY scripts/billing-grant.ts ./scripts/billing-grant.ts
COPY scripts/migrate-performance-storage.ts ./scripts/migrate-performance-storage.ts
COPY public ./public
RUN npm run build

FROM node:25-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:25-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 MEWA_FILE_STORE_BACKEND=postgres
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /app/package.json ./package.json
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN npx playwright install --with-deps chromium \
    && chmod -R a+rX /opt/playwright \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/dist ./dist
COPY --from=build /app/server ./server
COPY --from=build /app/src ./src
COPY --from=build /app/invitation-types.ts ./invitation-types.ts
COPY --from=build /app/account-identity.ts ./account-identity.ts
COPY --from=build /app/scripts/billing-grant.ts ./scripts/billing-grant.ts
COPY --from=build /app/scripts/migrate-performance-storage.ts ./scripts/migrate-performance-storage.ts
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/ready', {signal: AbortSignal.timeout(3000)}).then(r => { if (!r.ok) process.exit(1); return r.json(); }).then(v => { if (!v.ok) process.exit(1); }).catch(() => process.exit(1))"
CMD ["node", "--import", "tsx", "server/index.ts"]
