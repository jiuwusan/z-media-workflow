#!/bin/sh
set -eu

if [ "$#" -ne 2 ]; then
  printf '%s\n' 'Usage: notify-workflow.sh added|completed TORRENT_ID' >&2
  exit 2
fi

case "$1" in
  added) callback='/api/workflow/events/added' ;;
  completed) callback='/api/download-rules/completed' ;;
  *) exit 2 ;;
esac

hash=$2
case "$hash" in
  ''|*[!0123456789abcdefABCDEF]*) exit 2 ;;
esac
case ${#hash} in
  40|64) ;;
  *) exit 2 ;;
esac

: "${MEDIA_WORKFLOW_URL:?missing MEDIA_WORKFLOW_URL}"
: "${DOWNLOAD_COMPLETION_TOKEN:?missing DOWNLOAD_COMPLETION_TOKEN}"

payload=$(printf '{"hash":"%s"}' "$hash")
printf 'Authorization: Bearer %s\n' "$DOWNLOAD_COMPLETION_TOKEN" |
curl --fail --silent --show-error --connect-timeout 5 --max-time 15 --retry 2 \
  -H @- \
  -H 'Content-Type: application/json' \
  --data "$payload" \
  "${MEDIA_WORKFLOW_URL%/}$callback"
