# Step 4 — contact-crm: subscribe to lead.created, upsert contacts in Postgres

## What this step does
Adds the contact-crm service (port 3002). It subscribes to `lead.created` on
NATS JetStream and upserts the contact in Postgres with per-location dedupe:
same email/phone in the same location updates one contact, never two; a
redelivered event (NATS delivers at-least-once) is a no-op. A small read API
lets you verify what was written.

Design note (read this): the LLD originally had lead-ingest call contact-crm
over HTTP. Your Step 3 already returns 201 with a `leadId` and publishes the
event, so this step follows the event-driven shape instead — lead-ingest owns
intake + publish, contact-crm owns the CRM read model. No Step 3 code changes.

## 0. Step 2 patch FIRST (2 minutes, required before any stream exists)
Your running compose file is missing one NATS flag: without `-sd /data`,
JetStream stores data in the container's ephemeral `/tmp` and it is wiped on
recreate (breaking at-least-once replay). Fix it now — nothing to lose yet.
First confirm what your live file has (it is the pre-patch Step 2 file):
```bash
grep -n "command:" -A1 docker-compose.yml
# expect: command: ["-js", "-m", "8222"]  (no -sd, no /data)
grep -n natsdata docker-compose.yml
# expect: no output (no natsdata volume yet)
curl -s "http://localhost:8222/jsz?streams=true" | python3 -c "import sys,json; print(len(json.load(sys.stdin).get('streams') or []))"
# expect: 0 (no streams exist yet, so recreating nats loses nothing)
```
Then change the nats command line, old → new:
```yaml
# old:
    command: ["-js", "-m", "8222"]
# new:
    command: ["-js", "-sd", "/data", "-m", "8222"]
```
Under nats, after the `ports:` block, add:
```yaml
    volumes:
      - natsdata:/data
```
Under top-level `volumes:`, add:
```yaml
  natsdata:
    name: poc1-natsdata
```
Then:
```bash
docker compose up -d
docker volume ls | grep natsdata
# expect: poc1-natsdata
curl -s http://localhost:8222/jsz | head -c 200; echo
# expect: JSON with JetStream fields
```

## 1. Files to create (in ~/highlevel-poc1)
- `services/contact-crm/package.json`
- `services/contact-crm/tsconfig.json`
- `services/contact-crm/Dockerfile`
- `services/contact-crm/src/index.ts`
- `services/contact-crm/src/consumer.ts`
- `services/contact-crm/src/store.ts`
- `services/contact-crm/src/streams.ts`
- `services/contact-crm/src/routes.ts`
- `services/contact-crm/test/consumer.test.ts`
- `db/migrations/002_crm.sql` (leave any existing files in db/migrations alone)
- `steps/step-04/peek-lead-created.mjs` (diagnostic only, optional)

## 2. Create the crm tables
```bash
cd ~/highlevel-poc1
# create db/migrations/002_crm.sql with the Step 4 content, then:
docker compose down
docker volume rm poc1-pgdata
# ONLY the Postgres volume. Do NOT use `down -v` — it would also delete
# poc1-jenkins-home and poc1-redisdata and wipe the Jenkins setup from Step 2.
docker compose up -d
# Postgres re-runs initdb with the migrations. Any Step 3 test leads are gone
# (test data only). lead-ingest restarts too — harmless.
# WARNING: Redis is NOT reset, so Step 3 idempotency keys survive in Redis
# while their Postgres rows are gone. Re-posting with an OLD Idempotency-Key
# after this reset would replay a stale response with no new event. §5 uses
# fresh keys (lead-step4-1 / lead-step4-2), so this is safe as written — just
# never reuse a Step 3 key after the reset.
docker exec poc1-postgres psql -U poc -d poc1 -c "\dt crm.*"
# expect: contacts, contact_leads, opportunities, timeline_events
```

## 3. Install + unit tests (no Docker needed for tests)
```bash
npm install
npm test --workspace=@poc1/contact-crm
# expect: all tests pass (normalize + dedupe + routes: 401/403/404 paths)
```

## 4. Add contact-crm to the compose file + start it
Append the `contact-crm:` block from `compose-block.txt` under `services:`
in `docker-compose.yml` (if a `contact-crm:` block already exists, replace it
instead of appending — a duplicate key makes compose fail), then:
```bash
docker compose up -d --build contact-crm
docker compose ps
# expect: poc1-contact-crm "running" and "(healthy)"
docker logs poc1-contact-crm --tail 20
# expect: "stream created: LEADS", "stream created: DLQ", "listening on 3002"
# (on a restart the same lines read "stream exists: LEADS" / "stream exists: DLQ")
```

## 5. Verify (all must pass)
```bash
curl -s http://localhost:3002/healthz
# expect: {"status":"ok"}
curl -s http://localhost:3002/readyz
# expect: {"status":"ready"} (postgres + nats checks)

TOKEN="<same Bearer token as Step 3>"
# Post a NEW lead (same Step 3 curl, new email + new Idempotency-Key):
curl -s -X POST http://localhost:3001/v1/locations/loc_123/leads \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: lead-step4-1" \
  -d '{"email":"asha@example.com","phone":"+15550001111","name":"Asha"}'
# expect: 201 with a leadId — copy it into LEAD_ID:
LEAD_ID=<paste the leadId from the 201 response above>
echo "LEAD_ID=$LEAD_ID"
# expect: LEAD_ID=lead_... (non-empty)

curl -s http://localhost:3002/v1/locations/loc_123/contacts/lead/$LEAD_ID \
  -H "Authorization: Bearer $TOKEN"
# expect: 401 "token verification failed" — EXPECTED, not a failure:
# control-api does not exist yet, so every GET is 401 until it lands.
# Re-check this GET after control-api lands; the psql proof below is the
# real Step 4 test.

# Dedupe proof: post a SECOND lead with the SAME email (new key, new lead):
curl -s -X POST http://localhost:3001/v1/locations/loc_123/leads \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: lead-step4-2" \
  -d '{"email":"asha@example.com","phone":"+15550002222","name":"Asha"}'
# expect: 201 with a different leadId

docker exec poc1-postgres psql -U poc -d poc1 -c "SELECT count(*) FROM crm.contacts WHERE location_id='loc_123';"
# expect: 1 (two leads, one contact)
docker exec poc1-postgres psql -U poc -d poc1 -c "SELECT lead_id, contact_id FROM crm.contact_leads WHERE location_id='loc_123';"
# expect: 2 lead_ids pointing at the SAME contact_id
```

## 6. If the contact does not appear
- Check the logs first: `docker logs poc1-contact-crm --tail 30` — every
  received event is logged with leadId + outcome (created/updated/duplicate/dlq).
- Check the stream actually got the event (per-stream counts need
  `?streams=true` — bare `/jsz` shows only totals):
  `curl -s "http://localhost:8222/jsz?streams=true" | python3 -m json.tool | grep -B2 -A8 '"LEADS"'`
  If the LEADS stream shows 0 messages after a 201 from lead-ingest, that is
  consistent with lead-ingest publishing with core NATS (not JetStream) OR a
  swallowed JetStream publish failure — either way, report that back, do not
  debug alone.
- See the exact event shape (optional diagnostic):
  `node steps/step-04/peek-lead-created.mjs` in one terminal, then POST a lead
  in another. The consumer accepts top-level, `contact.*` and `lead.*` shapes.
- GET endpoints return 401 with "token verification failed": that means
  control-api is not running yet — expected until it lands. The consumer +
  psql proof above is the real Step 4 test; the GETs become usable once
  control-api exists.

## Done = healthz/readyz + both 201s + the two psql dedupe proofs pass.
## (The §5 GET is expected 401 until control-api lands — it is not part of
## Done for this step.) Next: Step 5 (carrier-simulator) — do not start it
## until you confirm this step.
