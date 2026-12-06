# HighLevel POC #1 — Multi-tenant Messaging + Durable Workflow Engine

Local demo of a multi-tenant messaging + durable workflow engine, inspired by HighLevel (GoHighLevel).

> A hands-on demo of a HighLevel-style revenue workload: lead → CRM → durable workflow → SMS/email → calendar → billing, with tenant isolation, idempotency, DLQ, DORA and FinOps.

## What HighLevel is

- AI-powered all-in-one sales/marketing operating system, agencies first, then the SMBs they serve.
- Modules: CRM/pipelines, lead capture, funnels/websites, calendars, payments (Stripe/PayPal/Square/NMI), unified messaging (SMS/email/WhatsApp/Messenger/Instagram), workflows/automation, reputation, AI Conversation/Voice/Reviews.
- Tenancy: **Agency (Company) → Location (sub-account)**, data logically separated by unique IDs on shared infrastructure.
- Pricing (verified 2026-12-05): Starter $97/mo (3 sub-accounts), Unlimited $297/mo, Founder $497/mo (SaaS Mode, rebilling with markup). Metered usage on top via prepaid wallets.
- Company-claimed scale (Lever posting, not independently audited): >1m businesses, 150+ countries, >2,000 people, >4bn API hits/day, 2.5bn message events/day, 250TB data, 250+ microservices, >1m domains.
- Compliance: SOC 2 Type II, ISO/IEC 27001:2022, GDPR/CCPA, HIPAA-ready with BAA. Hosting GCP + AWS, product infra US-resident.

## Manik Cloud example (the demo story)

Manik Cloud = IT + cloud services + teaching, Gorakhpur.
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
| Jenkins | 8080 | CI/CD: Install → Trivy Scan → Docker Build → DORA record |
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

## Jenkins + DORA — verified pipeline (2026-12-05)

- Jenkins: http://localhost:8080 — get admin password with `docker exec poc1-jenkins cat /var/jenkins_home/secrets/initialAdminPassword`
- Job: `poc1-pipeline`, **Pipeline script from SCM**, Git URL `https://github.com/manikcloud/highlevel-poc1.git`, branch `*/main`, Script Path `jenkins/Jenkinsfile`, **Lightweight checkout OFF** (ON = workspace empty, `package.json` not found).
- Trigger: **pollSCM `H/1 * * * *`** — Jenkins polls GitHub every minute (outbound, works from local Jenkins). GitHub webhook does NOT work to localhost:8080 (inbound, no public URL); webhook needs ngrok / Cloudflare Tunnel / VPS.
- Pipeline (see `jenkins/Jenkinsfile`): Install (`node -v`, `npm -v`, root `npm install`) → Trivy Scan → Docker Build (9 images) → post: record deployment to DORA exporter.
- **Pipeline successful 2026-12-05 (Build #13):** Install, Trivy Scan, Docker Build all green, DORA post recorded SUCCESS.
- DORA: http://localhost:3008/v1/dora — deploy frequency, lead time, change failure rate, time to restore. `/metrics` is the Prometheus endpoint. **DORA has no UI of its own — only JSON API.** UI options: Demo UI 8090 DORA section, or Prometheus + Grafana dashboard (next step).
- DORA_URL in Jenkins must be `http://host.docker.internal:3008` (dora-exporter runs on the Mac host, not in Docker). `http://dora-exporter:3008` fails with `Could not resolve host`.
- GitHub repo: `manikcloud/highlevel-poc1`.

### Jenkins Dockerfile — everything in code, nothing manual

`jenkins/Dockerfile` builds `jenkins/jenkins:lts` with Node 24, Docker CLI, curl, and all plugins via `jenkins-plugin-cli`, so a container recreate does not wipe them. Manual installs inside the container are lost on recreate — this Dockerfile is the permanent fix.

```dockerfile
FROM jenkins/jenkins:lts

USER root

RUN apt-get update && apt-get install -y \
    docker.io \
    curl \
    xz-utils \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-arm64.tar.xz -o /tmp/node.tar.xz \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node.tar.xz \
    && node -v && npm -v

RUN jenkins-plugin-cli --plugins \
    git \
    github \
    github-branch-source \
    nodejs \
    docker-workflow \
    docker-plugin \
    pipeline-utility-steps \
    pipeline-stage-view \
    workflow-aggregator \
    credentials \
    blueocean \
    junit \
    jacoco \
    cobertura \
    test-results-analyzer \
    warnings-ng \
    sonar \
    email-ext \
    slack

USER root
```

`docker-compose.yml` — Jenkins service builds from that Dockerfile and runs as root (so it can use the Docker socket):

```yaml
  jenkins:
    build:
      context: ./jenkins
      dockerfile: Dockerfile
    user: root
    container_name: poc1-jenkins
    ports:
      - "8080:8080"
      - "50000:50000"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - jenkins_home:/var/jenkins_home
```

Rebuild after any Dockerfile change:

```bash
docker compose up -d --build jenkins
docker exec poc1-jenkins docker --version
docker exec poc1-jenkins node -v
```

**Plugins — what each one does:**
- `git`, `github`, `github-branch-source`: Git SCM checkout, GitHub repos/branches
- `nodejs`: NodeJS tool (Node 24)
- `docker-workflow`, `docker-plugin`: Docker Pipeline steps, Docker agents
- `pipeline-utility-steps`, `pipeline-stage-view`, `workflow-aggregator`: Pipeline steps, stage view, Pipeline job type
- `credentials`: Credentials store (GitHub PAT / SSH key)
- `blueocean`: Blue Ocean pipeline UI
- `junit`: Unit test report UI (pass/fail per test)
- `jacoco`: JaCoCo Java code coverage report
- `cobertura`: Coverage report (also used for Node coverage)
- `test-results-analyzer`: Test history / trend
- `warnings-ng`: Lint / compiler warnings
- `sonar`: SonarQube quality gate
- `email-ext`, `slack`: Build success/fail notifications
- **Removed:** `dora-metrics` and `devops-metrics` — those plugin IDs do not exist in the Jenkins Plugin Center, `jenkins-plugin-cli` exits 1 on them and the whole Docker build fails. DORA UI is via the DORA API / Grafana, not a Jenkins plugin.

**Docker Build — where images are built:**
Docker images are NOT built inside the Jenkins container. Jenkins only runs the `docker build` CLI, which talks to the Mac host Docker daemon via `/var/run/docker.sock`. Images are built and stored on the Mac host — check with `docker images | grep poc1` in a Mac terminal.

**Docker Build fix (2026-12-05):** `docker build -t poc1-control-api ./services/control-api` fails — build context is the service folder, so `COPY packages/common` is not found. Correct form is root context with `-f`:

```bash
docker build -t "poc1-control-api:latest" -f "services/control-api/Dockerfile" .
```

The Jenkinsfile builds all 9 services that way, in a loop.

### Jenkins problems found and fixed (2026-12-05)

- `npm: not found` — Jenkins image has no Node. Fixed in Dockerfile (Node 24 tarball).
- `checkout scm is only available when using Multibranch Pipeline or Pipeline script from SCM` — job was inline Pipeline script. Fixed: job is Pipeline script from SCM.
- DORA post `Could not resolve host: dora-exporter` — fixed with `http://host.docker.internal:3008`.
- DORA post `commit is required` — `GIT_COMMIT` was empty. Fixed: fallback to `'manual'` in the post block, `currentBuild.currentResult` for status.
- `package.json not found` in workspace — Lightweight checkout ON, or GitHub repo empty / push not done. Fixed: Lightweight checkout OFF, push first, then Build Now.
- Docker Build `permission denied ... /var/run/docker.sock` — Jenkins ran as user `jenkins`, socket is root-owned. Fixed: `user: root` in compose.
- Docker CLI / Node lost on container recreate — manual installs live in the container layer, not the volume. Fixed: Dockerfile above.
- Git fetch `fatal: not in a git directory` after switching to root — stale workspace owned by the old user. Fixed: `docker exec poc1-jenkins sh -c 'rm -rf /var/jenkins_home/workspace/poc1-pipeline*'` (quotes matter — zsh on the Mac expands the unquoted glob locally), then Build Now.
- Billing unit test flaky: `ledger GET lists entries location-scoped, newest first` — `ORDER BY created_at DESC` only, two entries in the same millisecond tie and Postgres order is not guaranteed. Proper fix: add a `seq bigserial` column to `billing.ledger` and `ORDER BY seq DESC`. **Unit tests are ignored in the pipeline for now (user order 2026-12-05)** — Jenkinsfile has an Install stage only, no Test stage.

## Why a simple CRUD app is not enough

Single tenant, synchronous only, no async timers/queues/idempotency, no per-tenant quotas, no carrier failures, no metering/billing, no region/residency, no DORA/SLO. This POC proves all of those.

## Fixes found on the Mac run

- **v3:** NATS `push consumer requires deliver_subject` — `subscribe()` now uses `deliverTo(createInbox())`. Dockerfiles install `wget` (healthcheck needs it, node:24-alpine has none). Health route is `/healthz`, never `/health`.
- **v4:** Postgres password mismatch — explicit dev-only `.env` with matching `POSTGRES_PASSWORD` + `DATABASE_URL`; fresh start must do `docker compose down -v`.
- **v5:** Workflow race — `handleLeadCreated` polls for the contact every 5s up to 120s before throwing; NATS maxDeliver 5 → 20, ackWait 30s → 60s. Carrier inbox persisted to `inbox.json`. Start-all script + demo UI added. Unit tests 148/148 pass in VM (1 flaky billing ordering test — see Jenkins section above).

## Git move — what happened (2026-12-05)

- `move-to-git.sh` used `rsync --delete` without excluding `.git` — it deleted the `.git` folder in the repo. Fixed script excludes `.git`; the bug is recorded so it is not repeated.
- Repo is `manikcloud/highlevel-poc1` (SSH: `git@github.com:manikcloud/highlevel-poc1.git`, HTTPS in Jenkins: `https://github.com/manikcloud/highlevel-poc1.git`).
- Code lives at `~/highlevel-poc1-zip/highlevel-poc1` on the Mac. `.env`, `node_modules`, `logs`, `inbox.json` are gitignored and never committed — see `.gitignore` in the repo.

## What is NOT done yet

- Kubernetes (k3d): services currently run in Docker Compose + npm on host, NOT in K8s. Next: deploy the same 9 services to k3d.
- Global control plane / regional failover (POC #2): full multi-region GCP cannot be done on a Mac. Local simulation only: tenant→region placement, residency check (451), failover controller with 2 k3d namespaces as regions.
- Prometheus/Grafana: `/metrics` exists on services, Grafana dashboard not built yet.
- Calendar booking → review SMS, billing wallet/ledger, DORA dashboard: services exist and are healthy, end-to-end demo not yet run via UI.
- Unit tests in Jenkins: ignored for now; the 1 flaky billing ordering test needs the `seq` fix above before re-enabling.

## Repo layout

```
docker-compose.yml
jenkins/Jenkinsfile
jenkins/Dockerfile
db/migrations/001_control.sql … 006_dora.sql
packages/common/          # logger, auth, redis, NATS, Postgres pool, health routes
services/<name>/         # 9 services, each Fastify + TypeScript, node --watch src/index.ts
ui/server.mjs             # Demo UI, port 8090, server-side proxy (no CORS issue)
start-all.sh / stop-all.sh / logs.sh
.env.example / .env.local # localhost env for npm run; .env is gitignored, never commit it
```
