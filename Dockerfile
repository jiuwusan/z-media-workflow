FROM node:22-bookworm-slim AS dependencies
COPY --from=ghcr.io/pnpm/pnpm:12.26.0 /opt/pnpm /opt/pnpm
ENV PATH="/opt/pnpm:${PATH}"
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/

FROM dependencies AS build
RUN pnpm --filter @z-media-workflow/backend install --frozen-lockfile --ignore-scripts

COPY backend/nest-cli.json backend/tsconfig.json ./backend/
COPY backend/src/ ./backend/src/
RUN pnpm run build

FROM dependencies AS production-dependencies
RUN pnpm --filter @z-media-workflow/backend install --prod --frozen-lockfile --ignore-scripts

FROM node:22-bookworm-slim AS runtime
WORKDIR /app/backend
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000

COPY backend/package.json ./
COPY --from=production-dependencies /app/node_modules /app/node_modules
COPY --from=production-dependencies /app/backend/node_modules ./node_modules
COPY --from=build /app/backend/dist ./dist

USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health', { signal: AbortSignal.timeout(4000) }).then(response => { process.exitCode = response.ok ? 0 : 1; }, () => { process.exitCode = 1; })"]
CMD ["node", "dist/main.js"]
