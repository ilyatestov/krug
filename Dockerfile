# Multi-stage build for Krug chat server (non-root runtime)
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0

RUN addgroup -S krug && adduser -S -G krug krug

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json server.ts firebase-applet-config.json* ./
COPY src ./src
COPY frontend ./frontend
COPY docs ./docs

RUN mkdir -p /app/data/cache /app/data/logs /app/data/backups /app/data/storage /app/data/objects \
    && chown -R krug:krug /app

USER krug
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health" || exit 1

CMD ["node", "--import", "tsx", "server.ts"]
