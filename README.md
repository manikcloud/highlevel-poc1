# HighLevel POC #1 — Multi-tenant Messaging + Durable Workflow Engine

Local demo for the **Director, Cloud Infrastructure** interview at HighLevel (GoHighLevel).
Private company, HQ Dallas, Texas. Role: reports to VP, Cloud & Platform Engineering, leads ~35–40 people through Engineering Managers.

> **Goal is interview preparation, not product development.** This POC proves hands-on understanding of HighLevel's revenue workload: lead → CRM → durable workflow → SMS/email → calendar → billing, with tenant isolation, idempotency, DLQ, DORA and FinOps.

## What HighLevel is

- AI-powered all-in-one sales/marketing operating system, agencies first, then the SMBs they serve.
- Modules: CRM/pipelines, lead capture, funnels/websites, calendars, payments (Stripe/PayPal/Square/NMI), unified messaging (SMS/email/WhatsApp/Messenger/Instagram), workflows/automation, reputation, AI Conversation/Voice/Reviews.
- Tenancy: **Agency (Company) → Location (sub-account)**, data logically separated by unique IDs on shared infrastructure.
- Pricing (verified 2026-12-05): Starter $97/mo (3 sub-accounts), Unlimited $297/mo, Founder $497/mo (SaaS Mode, rebilling with markup). Metered usage on top via prepaid wallets.
- Company-claimed scale (Lever posting, not independently audited): >1m businesses, 150+ countries, >2,000 people, >4bn API hits/day, 2.5bn message events/day, 250TB data, 250+ microservices, >1m domains.
- Compliance: SOC 2 Type II, ISO/IEC 27001:2022, GDPR/CCPA, HIPAA-ready with BAA. Hosting GCP + AWS, product infra US-resident.

## Manik Cloud example (the demo story)

Manik Cloud = user's company, IT + cloud services + teaching, Gorakhpur.
Rohit, 22, Gorakhpur, BCA, searches "cloud computing course Gorakhpur" → website/funnel → form → CRM New Lead → instant SMS/WhatsApp → calendar demo Saturday 11 AM → reminders → demo AWS/GCP → follow-up → Stripe payment → onboarding → Google review after 7 days.

Telus dealer example (Founder $497): 5 stores = 5 sub-accounts, missed-call text-back, appointment, payment, renewal reminder. Telus itself would NOT use a $497 plan — too large — a dealer/partner would.

**Correction:** HighLevel does NOT find Google search leads automatically and does NOT guarantee leads. A lead exists only after a user clicks an ad/website and fills a form / WhatsApp / calls.

## Architecture

```mermaid
flowchart TB
    subgraph Tenants["Tenants — Agency → Location (Sub-account)"]
        AG[Agency Admin]
        LOC[Location / Sub-account]
        FORM[Lead Form / API Client]
    end
    subgraph Edge["Edge / Ingress — k3d"]
        ING[Ingress / Edge Router<br/>locationId → routing]
        AUTH[Auth — Location Token<br/>Company Token → Location Token]
    end
    subgraph Ingest["Ingest"]
        LI[lead-ingest — API Gateway<br/>POST /v1/locations/:locationId/leads<br/>Validate + Idempotency Key + Rate Limit]
        RL[(Redis — Token Bucket<br/>100 req / 10s per Location)]
    end
    subgraph Core["Core — CRM + Workflow"]
        CRM[contact-crm<br/>Contacts / Pipelines<br/>WHERE locationId = ? on every query]
        WE[workflow-engine<br/>Durable Runtime<br/>Trigger → Wait → Action<br/>Outbox + Timers + DLQ + Replay]
        CAL[calendar-svc<br/>Booking + Double-booking Guard]
        BILL[billing-meter<br/>Wallet Ledger<br/>$/execution, $/1000 messages]
    end
    subgraph Messaging["Messaging"]
        DISP[messaging-dispatcher<br/>SMS / Email / WhatsApp<br/>Per-tenant cap + Reputation + Retry]
        CARR[carrier-simulator<br/>Twilio / Mailgun / Meta Stub<br/>Latency + 429 + A2P Reject]
        SUPP[STOP Suppression List]
    end
    subgraph Data["Data Plane"]
        PG[(PostgreSQL 16<br/>Contacts, Workflows, Ledger<br/>locationId on every row)]
        NATS[NATS JetStream<br/>lead.created<br/>Durable Streams + DLQ]
        REDIS[(Redis<br/>Rate Limit + Delayed Timers)]
    end
    subgraph Platform["Platform — Jenkins + Observability"]
        JEN[Jenkins — CI/CD<br/>Build → Test → Scan → Sign<br/>Canary → Auto-rollback]
        DORA[dora-exporter<br/>Git + Jenkins + Incidents<br/>4 DORA Metrics]
        PROM[Prometheus + Grafana<br/>SLO / Error Budget / Cost]
        K6[k6 Load + Chaos<br/>Pod Kill / Noisy Tenant]
    end
    subgraph Control["Control"]
        CTRL[control-api<br/>Tenant Provisioning<br/>Tokens + Quotas]
    end
    AG --> CTRL
    LOC --> ING
    FORM --> ING
    ING --> AUTH
    AUTH --> LI
    LI --> RL
    LI --> CRM
    LI --> NATS
    CRM --> PG
    NATS --> WE
    WE --> REDIS
    WE --> PG
    WE --> DISP
    WE --> CAL
    WE --> BILL
    DISP --> CARR
    DISP --> SUPP
    DISP --> PG
    CARR --> DISP
    CAL --> PG
    BILL --> PG
    CTRL --> PG
    JEN --> LI
    JEN --> CRM
    JEN --> WE
    JEN --> DISP
    JEN --> DORA
    DORA --> PROM
    LI --> PROM
    WE --> PROM
    DISP --> PROM
    K6 --> LI
    K6 --> WE
```

Paste the Mermaid above at https://mermaid.live — full diagram is also in `poc1-architecture.mmd`.

## Services

| Service | Port | Role |
|---|---|---|
| control-api | 3000 | Agency/location provisioning, company + location tokens, `/internal/verify` |
| lead-ingest | 3001 | POST lead, validate, Idempotency-Key, Redis token bucket 100 req/10s, publish `lead.created` |
| contact-crm | 3002 | NATS consumer, Postgres upsert, UNIQUE(location_id, email/phone), read by id/lead/email/phone |
| workflow-engine | 3003 | Durable workflow: wait 10s → SMS → wait 10s → email, outbox, timers, DLQ, replay |
| messaging-dispatcher | 3004 | Send SMS/email/WhatsApp, per-tenant cap, retry, DLQ |
| carrier-simulator | 3005 | Twilio/Mailgun stub, latency, 429, A2P reject, inbox persisted to `inbox.json` |
| calendar-svc | 3006 | Appointments, double-booking guard, complete → review SMS |
| billing-meter | 3007 | Wallet ledger, cost per execution / per 1,000 messages |
| dora-exporter | 3008 | 4 DORA metrics, `/v1/dora`, `/metrics`, deployments + incidents |
| Demo UI | 8090 | Forms for agency/location/token/lead/contacts/inbox/executions/health — no curl needed |
| Jenkins | 8080 | CI/CD: Test → Scan → Docker Build → DORA record |
| PostgreSQL 16 | 5432 | 6 schemas: control, crm, workflow, calendar, billing, dora |
| Redis 7 | 6379 | Rate limit + delayed timers |
| NATS 2.10 JetStream | 4222 / 8222 | `lead.created`, durable streams, DLQ |

Health routes (all services): `GET /healthz` → `{"status":"ok"}`, `GET /readyz` → `{"status":"ready"}` or 503, `GET /metrics`.

Auth: `Authorization: Bearer <location-token>`. Get it via control-api: create agency → create location → mint location token. No token = 401. Wrong location = 403.

## Quick start (Mac, Docker Desktop)

```bash
unzip -o highlevel-poc1-v5.zip -d ~/highlevel-poc1-zip
cd ~/highlevel-poc1-zip/poc1
chmod +x start-all.sh stop-all.sh logs.sh
./start-all.sh
# Open http://localhost:8090
# Logs: ./logs.sh   /   ./logs.sh workflow-engine
# Stop:  ./stop-all.sh
```

`start-all.sh` starts infra in Docker (Postgres, Redis, NATS, Jenkins), runs root `npm install` once (per-service install breaks the `@poc1/common` workspace link), starts all 9 services + UI in background, logs to `logs/<service>.log`, prints a `/healthz` + `/readyz` table.

## Demo test (via UI at http://localhost:8090)

1. Create agency: Manik Cloud → agencyId + companyToken
2. Create location: Gorakhpur / Mau → locationId
3. Mint location token
4. Send lead: Raj, raj@example.com, +919999989999, new Idempotency-Key
5. Wait 60s
6. Contacts by email → Raj, pipelineStage New
7. Carrier inbox → SMS "Hi! Thanks for reaching out — we will be in touch shortly." delivered, then email delivered
8. Workflow executions → status completed
9. Health table → all 9 services ok/ready

**Verified on Mac 2026-12-05:** Rohit (lead_1796510102117skgb), Priya, Amit, Raj (lead_1796512131329awgu) — all leads received, contacts created in Postgres, SMS + email delivered to carrier inbox, workflow completed.

## Jenkins + DORA

- Jenkins: http://localhost:8080 — get admin password with `docker exec poc1-jenkins cat /var/jenkins_home/secrets/initialAdminPassword`
- Pipeline: `jenkins/Jenkinsfile` — Checkout → Install & Test → Trivy Scan (non-blocking) → Docker Build → post: record deployment to DORA exporter.
- Job must be **Pipeline script from SCM** (Git URL, Script Path `jenkins/Jenkinsfile`) — inline Pipeline script fails on `checkout scm`.
- DORA_URL in Jenkins must be `http://host.docker.internal:3008` (dora-exporter runs on the Mac host, not in Docker).
- DORA: http://localhost:3008/v1/dora — deploy frequency, lead time, change failure rate, time to restore. Currently 0 until a Jenkins build records a deployment.
- GitHub repo: `manikcloud/highlevel-poc1` — webhook to local Jenkins does NOT work (localhost, no public URL); use poll SCM (every 1 min in Jenkinsfile) or ngrok later.

## Why CRUD alone fails the Director interview

Single tenant, synchronous only, no async timers/queues/idempotency, no per-tenant quotas, no carrier failures, no metering/billing, no region/residency, no DORA/SLO. This POC proves all of those.

## Fixes found on the Mac run

- **v3:** NATS `push consumer requires deliver_subject` — `subscribe()` now uses `deliverTo(createInbox())`. Dockerfiles install `wget` (healthcheck needs it, node:24-alpine has none). Health route is `/healthz`, never `/health`.
- **v4:** Postgres password mismatch — explicit dev-only `.env` with matching `POSTGRES_PASSWORD` + `DATABASE_URL`; fresh start must do `docker compose down -v`.
- **v5:** Workflow race — `handleLeadCreated` polls for the contact every 5s up to 120s before throwing; NATS maxDeliver 5 → 20, ackWait 30s → 60s. Carrier inbox persisted to `inbox.json`. Start-all script + demo UI added. Unit tests 148/148 pass in VM.

## What is NOT done yet

- Kubernetes (k3d): services currently run in Docker Compose + npm on host, NOT in K8s. Next: deploy the same 9 services to k3d.
- Global control plane / regional failover (POC #2): full multi-region GCP cannot be done on a Mac. Local simulation only: tenant→region placement, residency check (451), failover controller with 2 k3d namespaces as regions.
- Prometheus/Grafana: `/metrics` exists on services, Grafana dashboard not built yet.
- Jenkins pipeline: job created, first run failed on `checkout scm` + DORA host — fix above, re-run needed.
- Calendar booking → review SMS, billing wallet/ledger, DORA dashboard: services exist and are healthy, end-to-end demo not yet run via UI.

## Interview prep — original flow

Mock prep file: `mock-interview-prep-2026-11-21.md` — 12 questions, 5 groups:
- A. Org leadership through managers (30/60/90, burnout/SLO, 24×7 CloudOps)
- B. Multi-region GCP architecture & resilience (new region, region-down incident, biggest incident + postmortem)
- C. Data residency & compliance (EU customer, SOC 2 / ISO 27001 evidence split)
- D. CI/CD, DORA & AI-generated code (PR volume, which DORA metric first)
- E. FinOps & AIOps (FinOps saving with numbers, measured AI impact)
- 4 stories to fill: multi-region failover/DR, big incident + postmortem, FinOps saving, CI/CD + DORA improvement.
- GCP↔AWS mapping in the mock file — translate AWS depth to GCP, never over-claim GCP.

Next step in the original flow: run Jenkins pipeline once → record DORA → check Prometheus `/metrics` → turn POC #1 into the DORA story → start Mock Q1 (30/60/90 days).

## Repo layout

```
docker-compose.yml
jenkins/Jenkinsfile
db/migrations/001_control.sql … 006_dora.sql
packages/common/          # logger, auth, redis, NATS, Postgres pool, health routes
services/<name>/         # 9 services, each Fastify + TypeScript, node --watch src/index.ts
ui/server.mjs             # Demo UI, port 8090, server-side proxy (no CORS issue)
start-all.sh / stop-all.sh / logs.sh
.env.example / .env.local # localhost env for npm run; .env is gitignored, never commit it
```
