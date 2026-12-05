#!/bin/zsh
# Bootstrap: start control-api, create agency + location, mint location token,
# then send a test lead and list contacts.
# Run from: ~/highlevel-poc1-zip/poc1
# Requires: lead-ingest (3001) and contact-crm (3002) already running, infra up.
set -e
cd ~/highlevel-poc1-zip/poc1
set -a; source .env.local; set +a
echo "Starting control-api on 3000..."
(cd services/control-api && npm install --silent >/dev/null 2>&1 || true)
(cd services/control-api && PORT=3000 nohup npm run dev > ../../control-api.log 2>&1 &)
sleep 6
curl -s http://localhost:3000/healthz; echo ""
echo "Creating agency Manik Cloud..."
AGENCY_JSON=$(curl -s -X POST http://localhost:3000/v1/agencies -H "Content-Type: application/json" -d '{"name":"Manik Cloud"}')
echo "$AGENCY_JSON"
AGENCY_ID=$(echo "$AGENCY_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['agencyId'])")
COMPANY_TOKEN=$(echo "$AGENCY_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['companyToken'])")
echo "Agency: $AGENCY_ID"
echo "Creating location Gorakhpur..."
LOC_JSON=$(curl -s -X POST http://localhost:3000/v1/locations -H "Content-Type: application/json" -d "{\"agencyId\":\"$AGENCY_ID\",\"name\":\"Gorakhpur\"}")
echo "$LOC_JSON"
LOCATION_ID=$(echo "$LOC_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['locationId'])")
echo "Location: $LOCATION_ID"
echo "Minting location token..."
TOKEN_JSON=$(curl -s -X POST http://localhost:3000/v1/locations/$LOCATION_ID/tokens -H "Authorization: Bearer $COMPANY_TOKEN" -H "Content-Type: application/json" -d '{}')
echo "$TOKEN_JSON"
LOCATION_TOKEN=$(echo "$TOKEN_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")
echo "LOCATION_ID=$LOCATION_ID" > /tmp/poc1-token.txt
echo "LOCATION_TOKEN=$LOCATION_TOKEN" >> /tmp/poc1-token.txt
echo "Saved to /tmp/poc1-token.txt"
echo "Sending test lead..."
curl -s -X POST http://localhost:3001/v1/locations/$LOCATION_ID/leads \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $LOCATION_TOKEN" \
  -H "Idempotency-Key: test-4" \
  -d '{"email":"rohit@example.com","phone":"+919999999999","name":"Rohit"}'; echo ""
sleep 2
echo "Listing contacts..."
curl -s http://localhost:3002/v1/locations/$LOCATION_ID/contacts -H "Authorization: Bearer $LOCATION_TOKEN"; echo ""
