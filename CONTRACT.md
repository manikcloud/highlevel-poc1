# POC #1 — Integration Contract (coordinator-owned, authoritative)

Source: LLD page `poc-1-lld-scope-and-containers` (LLD-0 to LLD-10) + HLD page
`poc-1-hld-messaging-workflow-engine` + research report. If this file and an
agent's memory disagree, THIS FILE wins. Do not invent endpoints, ports,
subjects, or table names.

## Ports (host-mapped, Docker Compose)

| Service | Port |
|---|---|
| postgres | 5432 |
| redis | 6379 |
| nats | 4222 (client), 8222 (monitor) |
| jenkins | 8080 (UI), 50000 (inbound agent) |
| control-api | 3000 |
| lead-ingest | 3001 |
| contact-crm | 3002 |
| workflow-engine | 3003 |
| messaging-dispatcher | 3004 |
| carrier-simulator | 3005 |
| calendar-svc | 3006 |
| billing-meter | 3007 |
| dora-exporter | 3008 |

## Environment variables (same names everywhere)

- `DATABASE_URL` — e.g. `postgres://poc:poc@postgres:5432/poc1`
- `PG_SCHEMA` — per service: `control`, `crm`, `workflow`, `calendar`, `billing`, `dora`
- `REDIS_URL` — `redis://redis:6379`
- `NATS_URL` — `nats://nats:4222`
- `TOKEN_SECRET` — shared HMAC secret for location/company tokens (dev dummy in `.env.example`)
- `CONTROL_API_URL` — `http://control-api:3000`
- `CONTACT_CRM_URL` — `http://contact-crm:3002`
- `DISPATCHER_URL` — `http://messaging-dispatcher:3004`
- `CARRIER_URL` — `http://carrier-simulator:3005`
- `BILLING_URL` — `http://billing-meter:3007`
- `CALENDAR_URL` — `http://calendar-svc:3006`
- `DORA_URL` — `http://dora-exporter:3008`
- `DEMO_WAIT_SECONDS` — workflow demo wait (default `300` per LLD; demo uses `10`)
- `PORT` — per service, from the table above.

## Auth model

- Tokens are JWTs (HS256, `TOKEN_SECRET`). Payload: `{type: "location"|"company", agencyId, locationId?, jti}`.
- control-api mints tokens and stores `sha256(jti)` in `control.location_tokens`.
  Rotate deletes/revokes the old row; the old token must then fail verification.
- Every business service verifies a token by calling control-api
  `POST /internal/verify {token}` → `200 {type, agencyId, locationId}` or `401`.
  No local signature-only shortcut: rotation must take effect immediately.
- Header: `Authorization: Bearer <token>`. Rules: bad/missing token → `401`;
  token whose `locationId` != path `:locationId` → `403`.

## Endpoints (exact; no extras)

### control-api :3000
- `POST /v1/agencies {name}` → `201 {agencyId, name, companyToken}`
  (the company token is returned here ONLY — it is the bootstrap credential
  for the agency; mint location tokens with it. Documented deviation: the
  LLD lists only `{agencyId, name}`, but without a returned company token
  there is no way to obtain one.)
- `POST /v1/locations {agencyId, name}` → `201 {locationId, agencyId, name}`
- `POST /v1/locations/:locationId/tokens` (company token) → `201 {token, type:"location"}`
- `POST /v1/locations/:locationId/tokens/rotate` → `201 {token}` (old revoked)
- `POST /internal/verify {token}` → `200 {type, agencyId, locationId}` / `401`
- `GET /healthz`, `GET /readyz`, `GET /metrics`

### lead-ingest :3001
- `POST /v1/locations/:locationId/leads` — body `{email, phone, name, source?}`,
  `Idempotency-Key` header (or `idempotencyKey` in body).
  Order: auth (401/403) → Redis token bucket 100 req/10s per location (101st → `429`)
  → idempotency replay → publish `lead.created` → `201 {leadId, status:"received"}`.
  contact-crm subscribes to `lead.created` and upserts the contact (event-driven;
  there is NO synchronous HTTP upsert call from lead-ingest — LLD-2's HTTP flow
  is superseded). Same key replayed 5× → same `leadId`, 1 event. Bad body → `400`.
- `GET /healthz`, `GET /readyz`, `GET /metrics`

### contact-crm :3002
- `GET /v1/locations/:locationId/contacts/lead/:leadId` → `200 {contact}` / `403` cross-tenant / `404` (Step 4; needs control-api or it 401s)
- `GET /v1/locations/:locationId/contacts/:contactId` → `200 {contact}` / `403` cross-tenant / `404`
- `GET /v1/locations/:locationId/contacts?email=` → `200 {contacts: [...]}`
- `GET /v1/locations/:locationId/contacts?phone=` → `200 {contacts: [...]}`
- `POST /v1/locations/:locationId/contacts {email, phone, name}` — DEFERRED, not in Step 4 (upsert happens event-driven via `lead.created`, not via this endpoint)
- `POST /v1/locations/:locationId/timeline {contactId, type, payload}` (internal; delivery receipts, appointments) — DEFERRED, not in Step 4
- `GET /healthz`, `GET /readyz`, `GET /metrics`

### workflow-engine :3003
- `POST /v1/locations/:locationId/workflows {name, steps}` — steps: `{kind: "wait"|"send_sms"|"send_email"|"move_pipeline"|"webhook", seconds?|to?|body?|stage?|url?}` → `201 {workflow}`
- `GET /v1/locations/:locationId/workflows/:id` → `200 {workflow}`
- `GET /v1/locations/:locationId/executions` → `200 {executions: [...]}`
- `POST /v1/dlq/:id/replay` → `202 {status:"replayed"}`
- Consumes `lead.created` → enrols contact in the location's default workflow
  ("new-lead": wait `DEMO_WAIT_SECONDS` → send SMS → wait → send email; on
  `appointment.booked` move pipeline to `Booked`; review SMS after completion).
  Scheduler: `next_run_at` + Redis sorted set, 1s tick. `sent_actions` row with
  `idempotency_key` UNIQUE is written BEFORE any send. 3 retries + backoff → DLQ.
- `GET /healthz`, `GET /readyz`, `GET /metrics`

### messaging-dispatcher :3004
- `POST /v1/locations/:locationId/messages {contactId, channel: "sms"|"email"|"whatsapp", body, idempotencyKey}` → `202 {messageId}`
- Consumes `message.send.requested`; max 5 concurrent sends per tenant;
  STOP suppression list; exponential backoff + jitter, max 3 attempts → NATS `dlq.message`.
  Publishes `message.delivered` / `message.failed` with delivery receipts.
- `GET /healthz`, `GET /readyz`, `GET /metrics`

### carrier-simulator :3005 (NO auth — local demo only, document this)
- `POST /sim/config {failureRate, latencyMs, rejectA2P}` → `200 {config}`
- `POST /send {to, channel, body, messageId, locationId}` → `200 {status: "delivered"|"failed"|"rejected", reason?}` (simulated latency/failure/429/A2P reject)
- `GET /inbox` → `200 {messages: [{messageId, locationId, to, channel, body, status, at}]}`
- `GET /inbox/:messageId` → `200 {message}` / `404`
- `GET /healthz`

### calendar-svc :3006
- `POST /v1/locations/:locationId/appointments {contactId, calendarId, startsAt, endsAt}` → `201 {appointment}` / `409` on clash
- `GET /v1/locations/:locationId/appointments` → `200 {appointments: [...]}`
- `POST /v1/locations/:locationId/appointments/:id/complete` → `200 {appointment}` (publishes `appointment.completed`)
- Publishes `appointment.booked` on create.
- `GET /healthz`, `GET /readyz`, `GET /metrics`

### billing-meter :3007
- `POST /internal/ledger {locationId, refId, type, units}` → `201` (idempotent via `UNIQUE(ref_id, type)`; replay → `200 {deduped:true}`)
- `GET /v1/locations/:locationId/wallet` → `200 {locationId, balance}`
- `GET /v1/locations/:locationId/ledger` → `200 {entries: [...]}`
- Wallet is created lazily with balance `1000` on first entry. 1 workflow
  execution = 1 unit, 1 SMS = 1 unit. Overage is allowed, never blocks.
- `GET /healthz`, `GET /readyz`, `GET /metrics`

### dora-exporter :3008
- `GET /metrics` — Prometheus text: `dora_deployment_frequency`,
  `dora_lead_time_seconds`, `dora_change_failure_rate`,
  `dora_time_to_restore_seconds` (plus `dora_deployments_total`, `dora_incidents_total`)
- `GET /v1/dora` → `200 {deployFrequencyPerDay, leadTimeSeconds, changeFailureRate, timeToRestoreSeconds, deployments, incidents}`
- `POST /v1/deployments {service, commit, status: "success"|"failure", startedAt, finishedAt}` → `201`
- `POST /v1/incidents {service, title, startedAt, resolvedAt?}` → `201`
- `POST /v1/incidents/:id/resolve {resolvedAt}` → `200`
- Local targets (LLD-10): lead time < 1h, change failure rate elite 0–15%, restore < 5 min.
- `GET /healthz`, `GET /readyz`

## NATS JetStream (subjects; every message carries `eventId`, `locationId`, `traceId`, `at`)

| Stream | Subjects |
|---|---|
| LEADS | `lead.created` |
| WORKFLOW | `workflow.step.due` |
| MESSAGING | `message.send.requested`, `message.delivered`, `message.failed` |
| APPTS | `appointment.booked`, `appointment.completed` |
| DLQ | `dlq.>` |

At-least-once delivery + idempotent consumers everywhere. Publishers/consumers
per LLD-4. A consumer restart must replay unacknowledged messages.

## Postgres schemas (one DB `poc1`)

- `control.agencies(id text PK, name text, created_at timestamptz)`
- `control.locations(id text PK, agency_id text FK, name text, created_at timestamptz)`
- `control.location_tokens(id uuid PK, location_id text FK, token_hash text, jti text UNIQUE, type text, revoked_at timestamptz, created_at timestamptz)`
- `crm.contacts(id uuid PK, location_id text, email text, phone text, name text, pipeline_stage text DEFAULT 'New', created_at, updated_at, UNIQUE(location_id,email), UNIQUE(location_id,phone))`
- `crm.contact_leads(location_id text, lead_id text, contact_id uuid FK, created_at, PRIMARY KEY(location_id, lead_id))` — at-least-once dedupe mapping, written in the same transaction as the upsert
- `crm.opportunities(id uuid PK, location_id text, contact_id uuid FK, stage text, value_cents int, created_at)`
- `crm.timeline_events(id uuid PK, location_id text, contact_id uuid, type text, payload jsonb, created_at)`
- `workflow.workflows(id uuid PK, location_id text, name text, steps jsonb, created_at)`
- `workflow.executions(id uuid PK, location_id text, workflow_id uuid FK, contact_id uuid, status text, current_step int, next_run_at timestamptz, created_at, updated_at)`
- `workflow.execution_steps(id uuid PK, execution_id uuid FK, step_index int, status text, attempts int, last_error text, created_at, updated_at)`
- `workflow.sent_actions(id uuid PK, location_id text, execution_id uuid FK, idempotency_key text UNIQUE, channel text, status text, created_at)`
- `calendar.appointments(id uuid PK, location_id text, calendar_id text, contact_id uuid, starts_at timestamptz, ends_at timestamptz, status text, created_at, UNIQUE(location_id, calendar_id, starts_at))`
- `billing.wallets(location_id text PK, balance int, created_at, updated_at)`
- `billing.ledger(id uuid PK, location_id text, ref_id text, type text, units int, created_at, UNIQUE(ref_id, type))`
- `dora.deployments(id uuid PK, service text, commit_sha text, status text, started_at timestamptz, finished_at timestamptz, created_at)`
- `dora.incidents(id uuid PK, service text, title text, started_at timestamptz, resolved_at timestamptz, created_at)`

Every query MUST filter `location_id = $1`. No query without a location filter
except control.agencies/locations lookups by id (which still verify ownership).

## `@poc1/common` API (Agent B implements; all services import only this)

- `createLogger(service)` → JSON logs `{ts, level, service, locationId?, traceId?, msg}`
- `verifyToken(token)` → `POST {CONTROL_API_URL}/internal/verify` → `{type, agencyId, locationId}` or throws `ApiError(401)`
- `requireLocation(req, locationId)` → verifies token, throws `ApiError(401|403)`
- `tokenBucket(locationId, limit=100, windowSec=10)` → `{allowed, remaining}` (Redis)
- `checkIdempotency(locationId, key)` / `storeIdempotency(locationId, key, value)` (Redis `SET NX`, 24h TTL)
- `connectNats()` → `{publish(subject, msg), subscribe(subject, handler)}` (durable, at-least-once)
- `getPool(schema)` → `pg` Pool with `search_path` set to the schema
- `registerHealthRoutes(fastify, checks)` → `/healthz`, `/readyz`, `/metrics` (plain-text counters)
- `ApiError(status, message)` — Fastify error handler maps it to `{error, message}`

## Done-test anchors (from LLD; integration agent verifies)

- 5× same idempotency key → 1 contact; 101st request in 10s → 429; bad token → 401; other location's token → 403.
- `docker kill` workflow-engine mid-wait → exactly one SMS (dedupe table proves it).
- Carrier at 30% failure → 100% eventual delivery, 0 duplicates.
- Noisy tenant at 10× quota → its bucket throttles, other tenants' p95 unchanged.
- Parallel same-slot bookings → one `201`, one `409`.
- Ledger entries exactly equal steps run; DLQ replay works after fixing a bad workflow.
