# syntax=docker/dockerfile:1.7
# Hongguo Full: one image, three roles (HONGGUO_ROLE=all | api | worker) plus the browser UI.
# The build context must contain build/ffmpeg/linux-x64/{ffmpeg,ffprobe,librempeg}
# (from the pinned official Linux release; see docs/docker.md).
# Target platform: linux/amd64 (bundled media tools are x86_64).

# ---- stage 1: build the web shell (same web/ + core/native UI modules as the desktop shell) ----
FROM node:22-bookworm-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY vite.config.js ./
COPY web/ ./web/
RUN npm run build:web

# ---- stage 2: production dependencies (axios is the only runtime dependency) ----
FROM node:22-bookworm-slim AS deps
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# ---- stage 3: runtime ----
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    DOWNLOAD_DIR=/downloads \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server/ ./server/
COPY core/native/ ./core/native/
COPY --from=web /app/dist-react ./dist-react
# Linux x64 media tools from the pinned official release; includes the ByteVC2 helper.
COPY build/ffmpeg/linux-x64/ffmpeg build/ffmpeg/linux-x64/ffprobe build/ffmpeg/linux-x64/librempeg /usr/local/bin/
COPY build/ffmpeg/COPYING.* build/ffmpeg/LICENSE.md build/ffmpeg/LIBREMPEG-* build/ffmpeg/FFMPEG-NOTICE.txt /usr/share/doc/hongguo-full/
COPY LICENSE NOTICE THIRD-PARTY-NOTICES.md /usr/share/doc/hongguo-full/
RUN test "$(uname -m)" = x86_64 || { echo 'hongguo-full image requires linux/amd64 (bundled media tools are x86_64)' >&2; exit 1; } \
    && chmod 755 /usr/local/bin/ffmpeg /usr/local/bin/ffprobe /usr/local/bin/librempeg \
    && rm -f server/*.test.cjs \
    && mkdir -p /data /downloads \
    && chown node:node /data /downloads
USER node
EXPOSE 3000
# Workers do not listen on HTTP; the API process answers /health.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "if(process.env.HONGGUO_ROLE==='worker')process.exit(0);fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.cjs"]
