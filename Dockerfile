FROM node:22-bookworm-slim AS build
WORKDIR /app
ARG APP_BASE_PATH=""
ENV NEXT_TELEMETRY_DISABLED=1 APP_BASE_PATH=${APP_BASE_PATH}

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY backend/package.json backend/package.json
COPY frontend/package.json frontend/package.json
RUN corepack enable && pnpm install --frozen-lockfile

COPY backend/ backend/
COPY frontend/ frontend/
RUN pnpm lint && pnpm build \
    && pnpm --filter z-media-workflow-backend deploy --prod /deploy/backend \
    && mkdir -p frontend/.next/standalone/frontend/.next \
    && cp -a frontend/.next/static frontend/.next/standalone/frontend/.next/static \
    && if [ -d frontend/public ]; then cp -a frontend/public frontend/.next/standalone/frontend/public; fi

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ARG APP_BASE_PATH=""
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PM2_HOME=/home/node/.pm2 APP_BASE_PATH=${APP_BASE_PATH}

COPY --from=build --chown=node:node /deploy/backend ./backend
COPY --from=build --chown=node:node /app/frontend/.next/standalone ./web
COPY --chown=node:node scripts/ecosystem.config.cjs scripts/container-start.sh ./

USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "const parts = (process.env.APP_BASE_PATH ?? '').split('/').filter(Boolean); const prefix = parts.length ? '/' + parts.join('/') : ''; fetch('http://127.0.0.1:3000' + prefix + '/api/health').then(async r => { const body = await r.json(); process.exit(r.status === 200 && body.code === 200 && body.data?.status === 'ok' ? 0 : 1); }).catch(() => process.exit(1))"]
CMD ["/bin/sh", "./container-start.sh"]
