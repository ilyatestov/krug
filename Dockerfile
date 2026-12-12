# Multi-stage build for Krug chat server (non-root runtime)
FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0

RUN groupadd -r krug && useradd -r -g krug -m krug

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json server.ts ./
COPY src ./src
COPY frontend ./frontend
COPY docs ./docs

RUN mkdir -p /app/data/cache /app/data/logs /app/data/backups /app/data/storage /app/data/objects \
    && chown -R krug:krug /app

USER krug
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.ts"]
