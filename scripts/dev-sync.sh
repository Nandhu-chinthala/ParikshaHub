#!/usr/bin/env bash
# Fast inner loop for development: compile locally, copy the compiled output into the RUNNING containers, restart them.
# (A full `docker compose build` takes minutes; this takes seconds.) Usage: scripts/dev-sync.sh [service ...]
set -euo pipefail
cd "$(dirname "$0")/.."
npx tsc -b
SERVICES=("$@")
[ ${#SERVICES[@]} -eq 0 ] && SERVICES=(application-service examination-service evaluation-service allocation-worker admit-card-worker scoring-worker)
for svc in "${SERVICES[@]}"; do
  for d in packages/*/dist apps/*/dist workers/*/dist simulators/*/dist; do
    [ -d "$d" ] && docker compose cp "$d/." "$svc:/app/$d/" >/dev/null 2>&1 || true
  done
done
docker compose restart "${SERVICES[@]}"
