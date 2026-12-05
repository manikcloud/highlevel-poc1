#!/bin/zsh
# POC #1 v5 — start everything from scratch on the Mac, in the background.
# Usage: ./start-all.sh
#   - Infra (postgres, redis, nats, jenkins) runs in Docker.
#   - All 9 app services + the demo UI run via node on the host (no 9 terminals).
#   - Logs go to logs/<service>.log — watch with ./logs.sh
#   - Stop everything with ./stop-all.sh
set -e
cd "$(dirname "$0")"
mkdir -p logs

# zsh array (note: plain $SERVICES does NOT word-split in zsh, so use an
# array + "${SERVICES[@]}" everywhere — that form works in zsh and bash).
SERVICES=(control-api:3000 lead-ingest:3001 contact-crm:3002 workflow-engine:3003 messaging-dispatcher:3004 carrier-simulator:3005 calendar-svc:3006 billing-meter:3007 dora-exporter:3008)

echo "== Stopping any previously started poc1 services =="
for pair in "${SERVICES[@]}"; do
  svc="${pair%%:*}"
  pkill -f "services/$svc" 2>/dev/null || true
done
pkill -f "ui/server.mjs" 2>/dev/null || true
sleep 1

echo "== Starting infra (postgres, redis, nats, jenkins) =="
docker compose up -d postgres redis nats jenkins

echo "== Waiting for Postgres to accept connections =="
for i in $(seq 1 30); do
  if docker exec poc1-postgres pg_isready -U "${POSTGRES_USER:-poc}" -d "${POSTGRES_DB:-poc1}" >/dev/null 2>&1; then
    echo "Postgres is ready."
    break
  fi
  if [ "$i" -eq 30 ]; then
    echo "ERROR: Postgres did not become ready in 60s. Run: docker compose ps; docker logs poc1-postgres --tail 20"
    exit 1
  fi
  sleep 2
done

echo "== Loading localhost env (.env.local) =="
set -a; source .env.local; set +a

echo "== Installing workspace dependencies (root npm install — never per-service) =="
npm install

echo "== Starting 9 services in background =="
for pair in "${SERVICES[@]}"; do
  svc="${pair%%:*}"
  port="${pair##*:}"
  (cd "services/$svc" && PORT="$port" nohup npm run dev > "../../logs/$svc.log" 2>&1 &)
  echo "  started $svc on $port (logs/$svc.log)"
done

echo "== Starting demo UI on 8090 =="
PORT=8090 nohup node ui/server.mjs > logs/ui.log 2>&1 &
echo "  started ui on 8090 (logs/ui.log)"

echo "== Waiting 8s for services to boot =="
sleep 8

echo ""
echo "== Health table (correct route is /healthz, never /health) =="
printf "%-22s %-6s %-10s %-10s\n" "SERVICE" "PORT" "HEALTHZ" "READYZ"
for pair in "${SERVICES[@]}"; do
  svc="${pair%%:*}"
  port="${pair##*:}"
  hz=$(curl -s -m 3 "http://localhost:$port/healthz" 2>/dev/null || echo "DOWN")
  if [ "$svc" = "carrier-simulator" ]; then
    rz="-"
  else
    rz=$(curl -s -m 3 "http://localhost:$port/readyz" 2>/dev/null || echo "DOWN")
  fi
  printf "%-22s %-6s %-10s %-10s\n" "$svc" "$port" "$hz" "$rz"
done
uz=$(curl -s -m 3 "http://localhost:8090/" -o /dev/null -w "%{http_code}" 2>/dev/null || echo "DOWN")
printf "%-22s %-6s %-10s %-10s\n" "ui" "8090" "HTTP $uz" "-"

echo ""
echo "Done. Demo UI: http://localhost:8090"
echo "Logs: ./logs.sh  (or ./logs.sh <service>, e.g. ./logs.sh workflow-engine)"
echo "Stop: ./stop-all.sh"
