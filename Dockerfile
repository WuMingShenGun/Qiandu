FROM node:24-bookworm-slim AS builder

WORKDIR /build

ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

RUN corepack enable && corepack prepare pnpm@11.7.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/desktop/package.json ./apps/desktop/package.json

RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json LICENSE ./
COPY packages/shared ./packages/shared
COPY apps/server ./apps/server
COPY apps/web ./apps/web

RUN pnpm --filter @qiandu/shared build \
  && pnpm --filter @qiandu/web build \
  && pnpm --filter @qiandu/server build \
  && pnpm --filter @qiandu/server --prod deploy --legacy /prod/server \
  && chmod -R a+rX /prod/server /build/apps/server/dist /build/apps/server/prompts /build/apps/web/dist /build/LICENSE

FROM node:24-bookworm-slim AS runtime

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    poppler-utils \
    fonts-noto-cjk \
    gosu \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
  QIANDU_HOST=0.0.0.0 \
  QIANDU_PORT=3721 \
  QIANDU_DATA_DIR=/data \
  QIANDU_AUTH_MODE=password \
  QIANDU_WEB_DIST_DIR=/app/apps/web/dist \
  QIANDU_PROMPTS_DIR=/app/apps/server/prompts \
  QIANDU_PDFJS_ASSETS_DIR=/app/apps/web/dist/pdfjs

COPY --from=builder /prod/server/package.json ./apps/server/package.json
COPY --from=builder /prod/server/node_modules ./apps/server/node_modules
COPY --from=builder /build/apps/server/dist ./apps/server/dist
COPY --from=builder /build/apps/server/prompts ./apps/server/prompts
COPY --from=builder /build/apps/web/dist ./apps/web/dist
COPY --from=builder /build/LICENSE ./LICENSE
COPY scripts/docker-entrypoint.sh /app/scripts/docker-entrypoint.sh

RUN chmod 0755 /app /app/apps /app/apps/server /app/apps/web /app/scripts /app/scripts/docker-entrypoint.sh \
  && chmod 0644 /app/LICENSE \
  && mkdir -p /data

EXPOSE 3721

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.QIANDU_PORT||3721)+'/v1/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Do NOT add USER node here: startup runs as root only to fix host-mounted
# /data ownership, then immediately drops privileges via `exec gosu`.
ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
