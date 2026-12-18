#!/bin/sh
set -eu

printf '%s\n' '[startup] Running database migrations.'
if node ./backend/node_modules/typeorm/cli.js migration:run -d ./backend/dist/database/data-source.js; then
  printf '%s\n' '[startup] Database migrations succeeded. Starting PM2.'
else
  status=$?
  printf '[startup] Database migration failed (exit %s).\n' "$status" >&2
  exit "$status"
fi

exec ./backend/node_modules/.bin/pm2-runtime ecosystem.config.cjs
