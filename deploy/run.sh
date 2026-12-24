#!/bin/sh
# "gapguard start" runs the app; "gapguard invite", "gapguard users" and so on are the admin commands.
# Hosts attach the /data disk as root. This hands it to an ordinary user and then runs as that user,
# so the app never has root's rights and never leaves files it can't open itself.
set -e
umask 077
cd /app
if [ "$1" = "start" ]; then set -- node dist/index.js; else set -- node dist/admin.js "$@"; fi
if [ "$(id -u)" = "0" ]; then
  data="$(dirname "$DATABASE_PATH")"
  mkdir -p "$data"
  chown -R node:node "$data"
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups --no-new-privs "$@"
fi
exec "$@"
