# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# 依赖层：只装生产依赖，装完即丢弃构建产物
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS deps

WORKDIR /app
ENV npm_config_fund=false \
    npm_config_audit=false \
    npm_config_update_notifier=false

COPY package.json package-lock.json ./
# 用 lockfile 安装，保证镜像内依赖与本地 / CI 完全一致
RUN npm ci --omit=dev

# ---------------------------------------------------------------------------
# 运行时：Node + ffmpeg（切片与元数据探测都依赖它）
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PUBLIC_PORT=8080 \
    ADMIN_PORT=8081 \
    ADMIN_ALLOW=loopback,private \
    TZ=UTC

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY web ./web

RUN mkdir -p /data/media/library /data/media/encoded /data/media/art /data/tmp /data/inbox \
 && chown -R node:node /data

USER node

EXPOSE 8080 8081
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/healthz || exit 1

CMD ["node", "server/index.js"]
