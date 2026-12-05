#!/bin/zsh
# POC #1 v5 — stop all poc1 services + infra. Keeps Docker volumes (data stays).
# Usage: ./stop-all.sh
set -e
cd "$(dirname "$0")"

# zsh array — see start-all.sh note about "${SERVICES[@]}".
SERVICES=(control-api lead-ingest contact-crm workflow-engine messaging-dispatcher carrier-simulator calendar-svc billing-meter dora-exporter)

echo "== Stopping 9 app services + demo UI =="
for svc in "${SERVICES[@]}"; do
  pkill -f "services/$svc" 2>/dev/null || true
done
pkill -f "ui/server.mjs" 2>/dev/null || true
sleep 1

echo "== Stopping infra (volumes kept — Postgres/NATS data survives) =="
docker compose down || true

echo "Stopped. Start again with ./start-all.sh"
