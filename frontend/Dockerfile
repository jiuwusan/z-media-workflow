FROM node:22-bookworm-slim AS build
COPY --from=ghcr.io/pnpm/pnpm:12.26.0 /opt/pnpm /opt/pnpm
ENV PATH="/opt/pnpm:${PATH}" NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
RUN pnpm --filter @z-media-workflow/frontend install --frozen-lockfile --ignore-scripts

COPY frontend/next.config.ts frontend/tsconfig.json ./frontend/
COPY frontend/src/ ./frontend/src/
ENV BUILD_STANDALONE=1 BACKEND_URL=http://z-media-workflow-backend:3000
RUN pnpm run build:frontend

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3001 BACKEND_URL=http://z-media-workflow-backend:3000

COPY --chown=node:node --from=build /app/frontend/.next/standalone ./
COPY --chown=node:node --from=build /app/frontend/.next/static ./frontend/.next/static

USER node
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/', { signal: AbortSignal.timeout(4000) }).then(response => { process.exitCode = response.ok ? 0 : 1; }, () => { process.exitCode = 1; })"]
CMD ["node", "frontend/server.js"]
