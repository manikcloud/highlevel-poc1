#!/usr/bin/env bash
# POC #1 — wait until the local stack is up, then exit 0.
# Waits for: postgres (TCP 5432), redis (TCP 6379), NATS monitor :8222
# (HTTP /healthz), and each app service's /healthz (ports 3000-3008).
# Exits non-zero on timeout. Run on the Mac after `docker compose up -d`.
#
# Usage: ./scripts/wait-for.sh [timeout-seconds]   (default 120)
# Requires: node (TCP probes) + curl (HTTP probes) on the host.
set -euo pipefail

TIMEOUT="${1:-120}"
HOST="${WAIT_FOR_HOST:-localhost}"
START="$(date +%s)"

deadline() {
  local now
  now="$(date +%s)"
  if [ $((now - START)) -ge "$TIMEOUT" ]; then
    echo "wait-for: TIMEOUT after ${TIMEOUT}s waiting for $1" >&2
    exit 1
  fi
}

# TCP probe via a tiny node one-liner (no pg_isready/redis-cli/nc needed).
wait_for_tcp() {
  local label="$1" port="$2"
  echo "wait-for: $label (tcp ${HOST}:${port}) ..."
  while true; do
    if node -e "const net=require('net');const s=net.connect({host:process.argv[1],port:Number(process.argv[2])},()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),2000);" "$HOST" "$port" 2>/dev/null; then
      echo "wait-for: $label OK"
      return 0
    fi
    deadline "$label"
    sleep 2
  done
}

wait_for_http() {
  local label="$1" url="$2"
  echo "wait-for: $label ($url) ..."
  while true; do
    if curl -fsS --max-time 3 "$url" >/dev/null 2>&1; then
      echo "wait-for: $label OK"
      return 0
    fi
    deadline "$label"
    sleep 2
  done
}

wait_for_tcp "postgres" 5432
wait_for_tcp "redis" 6379
wait_for_http "nats monitor" "http://${HOST}:8222/healthz"

for entry in \
  "control-api:3000" \
  "lead-ingest:3001" \
  "contact-crm:3002" \
  "workflow-engine:3003" \
  "messaging-dispatcher:3004" \
  "carrier-simulator:3005" \
  "calendar-svc:3006" \
  "billing-meter:3007" \
  "dora-exporter:3008"; do
  name="${entry%%:*}"
  port="${entry##*:}"
  wait_for_http "$name" "http://${HOST}:${port}/healthz"
done

echo "wait-for: all services healthy"
