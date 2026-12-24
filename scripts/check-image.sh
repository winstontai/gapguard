#!/usr/bin/env bash
# Starts the built image the way a host does, and checks that it runs, restarts and restores.
# Usage: scripts/check-image.sh <image>
set -euo pipefail
image="$1"
name="gapguard-check-$$"
settings=(-e PUBLIC_URL=http://localhost:18788 -e ENCRYPTION_KEY="$(openssl rand -base64 32)" -e RUN_MODE=mainnet-dry-run
  -e SOLANA_RPC_URL=https://api.mainnet-beta.solana.com -e SOLANA_WS_URL=wss://api.mainnet-beta.solana.com
  -e MAX_USD_PER_HEDGE=100 -e MAX_DAILY_USD=500 -e MIN_SECONDS_BETWEEN_HEDGES=30)
trap 'docker logs "$name" 2>&1 | tail -30; docker rm -f "$name" >/dev/null 2>&1; docker volume rm "$name" >/dev/null 2>&1' EXIT

start() { docker run -d --name "$name" -v "$name:/data" -p 18788:8788 "${settings[@]}" "$image" >/dev/null; }
once() { docker run --rm -v "$name:/data" "${settings[@]}" "$image" "$@"; }
healthy() {
  for _ in $(seq 30); do curl -fs localhost:18788/healthz >/dev/null && return; sleep 1; done
  echo "never became healthy"; return 1
}
expect() { [ "$2" = "$3" ] || { echo "$1: expected $2, got $3"; return 1; }; }
status() { curl -s -o /dev/null -w '%{http_code}' "localhost:18788$1"; }

start; healthy
expect "signed-out page" 302 "$(status /)"
expect "signed-out data" 401 "$(status /api/state)"
expect "sign-in page" 200 "$(status /login)"
expect "runs as" node "$(docker exec "$name" stat -c %U /proc/1)"
docker exec "$name" gapguard owner owner@example.com | grep -q '#reset='
docker exec "$name" gapguard backup
expect "files owned by others" "" "$(docker exec "$name" find /data ! -user node)"

docker stop -t 10 "$name" >/dev/null
expect "exit code" 0 "$(docker inspect -f '{{.State.ExitCode}}' "$name")"
backup="$(docker run --rm -v "$name:/data" --entrypoint sh "$image" -c 'ls /data/backups/*.sqlite | tail -1')"
once restore "$backup"
docker rm "$name" >/dev/null
start; healthy
docker exec "$name" gapguard users | grep -q owner@example.com
echo "image works"
