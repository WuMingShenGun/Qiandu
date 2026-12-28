#!/bin/sh
set -eu

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
DATA_DIR="${QIANDU_DATA_DIR:-/data}"

is_positive_int() {
  case "$1" in
    ''|0|0*|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

if ! is_positive_int "$PUID"; then
  printf 'Invalid PUID "%s": expected a positive non-zero integer (for example 1000).\n' "$PUID" >&2
  exit 1
fi

if ! is_positive_int "$PGID"; then
  printf 'Invalid PGID "%s": expected a positive non-zero integer (for example 1000).\n' "$PGID" >&2
  exit 1
fi

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR/db" "$DATA_DIR/books" "$DATA_DIR/derived" "$DATA_DIR/secrets" "$DATA_DIR/logs"
  chmod 0700 "$DATA_DIR/secrets"
  chown -R "$PUID:$PGID" "$DATA_DIR"
  exec gosu "$PUID:$PGID" node apps/server/dist/main.js "$@"
fi

mkdir -p "$DATA_DIR/db" "$DATA_DIR/books" "$DATA_DIR/derived" "$DATA_DIR/secrets" "$DATA_DIR/logs"
chmod 0700 "$DATA_DIR/secrets"
exec node apps/server/dist/main.js "$@"
