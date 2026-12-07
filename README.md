# HighLevel POC #1 — Multi-tenant Messaging + Durable Workflow Engine

![Node.js](https://img.shields.io/badge/Node.js-24-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-29-2496ED?logo=docker&logoColor=white)
![Jenkins](https://img.shields.io/badge/Jenkins-LTS-D24939?logo=jenkins&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white)
![NATS](https://img.shields.io/badge/NATS-JetStream-27AAE1?logo=nats&logoColor=white)

Local demo of a multi-tenant messaging + durable workflow engine, inspired by HighLevel (GoHighLevel).

> A hands-on demo of a HighLevel-style revenue workload: lead → CRM → durable workflow → SMS/email → calendar → billing, with tenant isolation, idempotency, DLQ, DORA metrics and a full Jenkins CI/CD pipeline.

## Contents

- [What this POC is](#what-this-poc-is)
- [Architecture](#architecture)
- [Services](#services)
- [Quick start (Mac, Docker Desktop)](#quick-start-mac-docker-desktop)
- [Demo walkthrough](#demo-walkthrough)
- [Jenkins setup](#jenkins-setup) · [Jenkins reports](jenkins/README.md)
- [Observability setup, UI links, and interview walkthrough](observability/README.md)
- [Jenkins Dockerfile](#jenkins-dockerfile)
- [CI/CD pipeline](#cicd-pipeline)
- [Test environment](#test-environment)
- [Smoke, tenant-isolation and ZAP tests](#smoke-tenant-isolation-and-zap-tests)
- [DORA metrics](#dora-metrics)
- [Fixes log (2026-12-05 to 2026-12-06)](#fixes-log-2026-12-05-to-2026-12-06)
- [What is not done yet](#what-is-not-done-yet)
- [Repo layout](#repo-layout)
- [Gitignore and secrets](#gitignore-and-secrets)

## What this POC is

A small, real, multi-tenant product built with Node.js + TypeScript, running in containers on a Mac with Docker Desktop. It models the core HighLevel flow:

**Agency (Company) → Location (sub-account) → lead → CRM contact → durable workflow → SMS/email → calendar → billing.**

- **Multi-tenant:** every row and every API call is scoped by `locationId`. One location's token cannot read another location's data (403).
- **Durable workflow:** wait → SMS → wait → email. A pod/container kill must not send the same SMS twice. Timers, outbox, DLQ and replay are built in.
- **Idempotency:** every lead POST carries an `Idempotency-Key`. A retry with the same key returns the same lead, never a duplicate.
- **Rate limiting:** Redis token bucket, 100 req / 10s per location. A noisy tenant cannot starve the others.
- **Carrier failures:** the carrier simulator returns latency, 429 and A2P rejections, so retries and DLQ are exercised for real.
- **Metering:** billing-meter keeps a wallet ledger — cost per execution and per 1,000 messages.
- **DORA:** every Jenkins build records a deployment, so deploy frequency, lead time, change failure rate and time to restore are real numbers, not guesses.

### Why a simple CRUD app is not enough

Single tenant, synchronous only, no async timers/queues/idempotency, no per-tenant quotas, no carrier failures, no metering/billing, no region/residency, no DORA/SLO. This POC proves all of those.

### What HighLevel is (background)

- AI-powered all-in-one sales/marketing operating system, agencies first, then the SMBs they serve.
- Modules: CRM/pipelines, lead capture, funnels/websites, calendars, payments (Stripe/PayPal/Square/NMI), unified messaging (SMS/email/WhatsApp/Messenger/Instagram), workflows/automation, reputation, AI Conversation/Voice/Reviews.
- Tenancy: **Agency (Company) → Location (sub-account)**, data logically separated by unique IDs on shared infrastructure.
- Pricing (verified 2026-12-05): Starter $97/mo (3 sub-accounts), Unlimited $297/mo, Founder $497/mo (SaaS Mode, rebilling with markup). Metered usage on top via prepaid wallets.
- Company-claimed scale (Lever posting, not independently audited): >1m businesses, 150+ countries, >2,000 people, >4bn API hits/day, 2.5bn message events/day, 250TB data, 250+ microservices, >1m domains.
- Compliance: SOC 2 Type II, ISO/IEC 27001:2022, GDPR/CCPA, HIPAA-ready with BAA. Hosting GCP + AWS, product infra US-resident.

**Correction:** HighLevel does NOT find Google search leads automatically and does NOT guarantee leads. A lead exists only after a person clicks an ad/website and fills a form / WhatsApp / calls.

### Demo story — Manik Cloud

Manik Cloud = IT + cloud services + teaching, Gorakhpur. Rohit, 22, Gorakhpur, BCA, searches "cloud computing course Gorakhpur" → website/funnel → form → CRM New Lead → instant SMS/WhatsApp → calendar demo Saturday 11 AM → reminders → demo AWS/GCP → follow-up → Stripe payment → onboarding → Google review after 7 days.

## Architecture

```mermaid
flowchart TB
    subgraph Tenants["Tenants — Agency → Location (Sub-account)"]
        AG[Agency Admin]
        LOC[Location / Sub-account]
        FORM[Lead Form / API Client]
    end
    subgraph Edge["Edge"]
        CTRL[control-api :3000<br/>Tenant Provisioning<br/>Company Token → Location Token]
    end
    subgraph Ingest["Ingest"]
        LI[lead-ingest :3001<br/>POST /v1/locations/:locationId/leads<br/>Validate + Idempotency Key + Rate Limit]
        RL[(Redis :6379<br/>Token Bucket<br/>100 req / 10s per Location)]
    end
    subgraph Core["Core — CRM + Workflow"]
        CRM[contact-crm :3002<br/>Contacts / Pipelines<br/>WHERE locationId = ? on every query]
        WE[workflow-engine :3003<br/>Durable Runtime<br/>Wait → SMS → Wait → Email<br/>Outbox + Timers + DLQ + Replay]
        CAL[calendar-svc :3006<br/>Booking + Double-booking Guard]
        BILL[billing-meter :3007<br/>Wallet Ledger<br/>$/execution, $/1000 messages]
    end
    subgraph Messaging["Messaging"]
        DISP[messaging-dispatcher :3004<br/>SMS / Email / WhatsApp<br/>Per-tenant cap + Retry + DLQ]
        CARR[carrier-simulator :3005<br/>Twilio / Mailgun Stub<br/>Latency + 429 + A2P Reject<br/>Inbox persisted to inbox.json]
    end
    subgraph Data["Data Plane"]
        PG[(PostgreSQL 16 :5432<br/>Schemas: control, crm, workflow,<br/>calendar, billing, dora)]
        NATS[NATS JetStream :4222<br/>lead.created<br/>Durable Streams + DLQ]
    end
    subgraph Platform["Platform — Jenkins + Observability"]
        JEN[Jenkins :8080<br/>CI/CD — see pipeline below]
        DORA[dora-exporter :3008<br/>4 DORA Metrics<br/>/v1/dora + /metrics]
        UI[Demo UI :8090<br/>Forms for agency / location /<br/>token / lead / contacts / inbox]
    end
    AG --> CTRL
    FORM --> LI
    LI --> RL
    LI --> NATS
    LI --> CRM
    CRM --> PG
    NATS --> WE
    WE --> PG
    WE --> DISP
    WE --> CAL
    WE --> BILL
    DISP --> CARR
    DISP --> PG
    CARR --> DISP
    CAL --> PG
    BILL --> PG
    CTRL --> PG
    UI --> CTRL
    UI --> LI
    UI --> CRM
    UI --> WE
    UI --> CARR
    JEN --> LI
    JEN --> CRM
    JEN --> WE
    JEN --> DISP
    JEN --> DORA
```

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
| Jenkins | 8080 / 50000 | CI/CD pipeline (see below) |
| PostgreSQL 16 | 5432 | 6 schemas: control, crm, workflow, calendar, billing, dora |
| Redis 7 | 6379 | Rate limit + delayed timers |
| NATS 2.10 JetStream | 4222 / 8222 | `lead.created`, durable streams, DLQ |

Health routes (all services): `GET /healthz` → `{"status":"ok"}`, `GET /readyz` → `{"status":"ready"}` or 503, `GET /metrics`.

Auth: `Authorization: Bearer <location-token>`. Get it via control-api: create agency → create location → mint location token. No token = 401. Wrong location = 403.

## Quick start (Mac, Docker Desktop)

Prerequisites: Docker Desktop running, Node.js 22+, Git.

```bash
git clone git@github.com:manikcloud/highlevel-poc1.git
cd highlevel-poc1
chmod +x start-all.sh stop-all.sh logs.sh
./start-all.sh
# Open http://localhost:8090
# Logs: ./logs.sh        /   ./logs.sh workflow-engine
# Stop:  ./stop-all.sh
```

What `start-all.sh` does:

- Starts infra in Docker only: Postgres, Redis, NATS, Jenkins.
- Runs root `npm install` once. Per-service `npm install` breaks the `@poc1/common` workspace link — never run it inside a service folder.
- Starts all 9 app services + the demo UI on the host with `npm run dev`, in the background.
- Logs to `logs/<service>.log`, then prints a `/healthz` + `/readyz` table.
- `stop-all.sh` stops the services and UI, then `docker compose down` (volumes kept, so data survives).

Environment: services do not load dotenv automatically. Each terminal needs the localhost env exported (`.env.local` is the host-run file; `.env` is the Docker/Postgres file). The dev-only Postgres password in these files is `pocpass`. Never commit `.env`.

## Demo walkthrough

Via the UI at http://localhost:8090:

1. Create agency: Manik Cloud → agencyId + companyToken
2. Create location: Gorakhpur / Mau → locationId
3. Mint location token
4. Send lead: Raj, raj@example.com, +919999989999, new Idempotency-Key
5. Wait ~60 seconds
6. Contacts by email → Raj, pipelineStage New
7. Carrier inbox → SMS "Hi! Thanks for reaching out — we will be in touch shortly." delivered, then email delivered
8. Workflow executions → status completed
9. Health table → all 9 services ok/ready

**Verified on Mac 2026-12-05:** Rohit (`lead_1796510102117skgb`), Priya, Amit, Raj (`lead_1796512131329awgu`) — all leads received, contacts created in Postgres, SMS + email delivered to the carrier inbox, workflow completed.

## Jenkins setup

- Jenkins: http://localhost:8080
- Get the initial admin password:

```bash
docker exec poc1-jenkins cat /var/jenkins_home/secrets/initialAdminPassword
```

- Job: `poc1-pipeline`

| Setting | Value |
|---|---|
| Job type | Pipeline |
| Definition | Pipeline script from SCM |
| SCM | Git |
| Repository URL | `https://github.com/manikcloud/highlevel-poc1.git` |
| Credentials | none (public repo) |
| Branch Specifier | `*/main` |
| Script Path | `jenkins/Jenkinsfile` |
| Lightweight checkout | OFF (ON = empty workspace, `package.json` not found) |
| Trigger | Poll SCM, `H/1 * * * *` |

**Poll SCM, not webhook:** Jenkins polls GitHub every minute (outbound, works from local Jenkins). A GitHub webhook does NOT reach localhost:8080 (inbound, no public URL). A webhook needs ngrok / Cloudflare Tunnel / VPS.

**Pipeline successful 2026-12-05 (Build #13):** Install, Trivy Scan, Docker Build all green, DORA post recorded SUCCESS.

## Jenkins Dockerfile

Everything is in code, nothing manual. `jenkins/Dockerfile` builds `jenkins/jenkins:lts` with Node 24, Docker CLI, Docker Compose v2, Semgrep, gitleaks and all plugins via `jenkins-plugin-cli`, so a container recreate does not wipe them. Manual installs inside the container are lost on recreate — this Dockerfile is the permanent fix.

```dockerfile
FROM jenkins/jenkins:lts

USER root

RUN apt-get update && apt-get install -y \
    docker.io \
    curl \
    xz-utils \
    python3-venv \
    && rm -rf /var/lib/apt/lists/*

# Docker Compose v2 plugin — docker.io alone does NOT ship it.
# Without this, `docker compose` inside Jenkins fails with
# "docker: 'compose' is not a docker command."
RUN mkdir -p /usr/local/lib/docker/cli-plugins \
    && curl -fsSL https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-linux-aarch64 \
       -o /usr/local/lib/docker/cli-plugins/docker-compose \
    && chmod +x /usr/local/lib/docker/cli-plugins/docker-compose

# Node v24.11.0 (linux-arm64)
RUN curl -fsSL https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-arm64.tar.xz -o /tmp/node.tar.xz \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node.tar.xz \
    && node -v && npm -v

# Semgrep 1.168.0 in a venv
RUN python3 -m venv /opt/semgrep \
    && /opt/semgrep/bin/pip install --no-cache-dir semgrep==1.168.0

# gitleaks v8.30.1
COPY --from=ghcr.io/gitleaks/gitleaks:v8.30.1 /usr/bin/gitleaks /usr/local/bin/gitleaks

RUN jenkins-plugin-cli --plugins \
    git \
    github \
    github-branch-source \
    nodejs \
    docker-workflow \
    docker-plugin \
    pipeline-utility-steps \
    pipeline-stage-view \
    pipeline-dora-metrics:65.vd3d7fedf5339 \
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
    slack \
    htmlpublisher

USER root
```

`docker-compose.yml` — the Jenkins service builds from that Dockerfile and runs as root, so it can use the Docker socket:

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
docker exec poc1-jenkins docker compose version
docker exec poc1-jenkins node -v
```

**Plugins — what each one does:**

| Plugin | Purpose |
|---|---|
| `git`, `github`, `github-branch-source` | Git SCM checkout, GitHub repos/branches |
| `nodejs` | NodeJS tool (Node 24) |
| `docker-workflow`, `docker-plugin` | Docker Pipeline steps, Docker agents |
| `pipeline-utility-steps`, `pipeline-stage-view`, `workflow-aggregator` | Pipeline steps, stage view, Pipeline job type |
| `pipeline-dora-metrics:65.vd3d7fedf5339` | DORA metrics view in Jenkins |
| `credentials` | Credentials store (GitHub PAT / SSH key) |
| `blueocean` | Blue Ocean pipeline UI |
| `junit` | Unit test report UI (pass/fail per test) |
| `jacoco` | JaCoCo Java code coverage report |
| `cobertura` | Coverage report (also used for Node coverage) |
| `test-results-analyzer` | Test history / trend |
| `warnings-ng` | Lint / compiler warnings |
| `sonar` | SonarQube quality gate |
| `email-ext`, `slack` | Build success/fail notifications |
| `htmlpublisher` | Publishes the OWASP ZAP HTML report on the build page |

**Removed:** `dora-metrics` and `devops-metrics` — those plugin IDs do not exist in the Jenkins Plugin Center, `jenkins-plugin-cli` exits 1 on them and the whole Docker build fails.

**Docker Build — where images are built:** Docker images are NOT built inside the Jenkins container. Jenkins only runs the `docker build` CLI, which talks to the Mac host Docker daemon via `/var/run/docker.sock`. Images are built and stored on the Mac host — check with `docker images | grep poc1` in a Mac terminal.

## CI/CD pipeline

`jenkins/Jenkinsfile` — declarative pipeline, timeout 30 minutes, `pollSCM('H/1 * * * *')`, `DORA_URL = 'http://host.docker.internal:3008'`.

```mermaid
flowchart LR
    A[Secret Scan<br/>Gitleaks] --> B[Install<br/>npm ci]
    B --> C[Typecheck<br/>TypeScript]
    C --> D[Workspace Tests<br/>Node.js + JUnit]
    D --> E[SAST<br/>Semgrep]
    E --> F[SCA<br/>npm audit]
    F --> G[Docker Build<br/>9 images]
    G --> H[Trivy Scan<br/>SARIF + CycloneDX]
    H --> I[Deploy to Test<br/>poc1-test env]
    I --> J[Smoke Test<br/>lead → SMS]
    J --> K[Tenant-Isolation<br/>own 200 / cross 403]
    K --> L[OWASP ZAP<br/>Baseline]
    L --> M[Post always<br/>publishHTML ZAP Report<br/>+ DORA record]
```

| Stage | What it does |
|---|---|
| Secret Scan — Gitleaks | `gitleaks git --log-opts=HEAD --redact=100 --verbose --no-banner --no-color` — scans git history for leaked secrets |
| Install Locked Dependencies — npm ci | Prints `node -v` / `npm -v`, then `npm ci` (locked deps, reproducible) |
| Check Workspace Types — TypeScript | `npm run typecheck` across all workspaces |
| Run Workspace Test Suites — Node.js | Deletes old `.ci-junit.xml`, runs `npm test` with spec + JUnit reporters, `junit testResults: 'packages/*/.ci-junit.xml,services/*/.ci-junit.xml'` |
| Static Application Security Testing (SAST) — Semgrep | `semgrep scan --config p/javascript --config p/typescript --metrics off --strict --sarif --output semgrep.sarif packages services`, `recordIssues` SARIF, archives `semgrep.sarif` |
| Software Composition Analysis (SCA) — npm audit | `npm audit --json --audit-level=info`, `node scripts/npm-audit-report.mjs`, `recordIssues` SARIF, archives JSON + SARIF |
| Build Service Container Images — Docker | Builds all 9 services, tags `poc1-<svc>:latest` and `poc1-<svc>:<GIT_COMMIT>-<BUILD_NUMBER>`, writes `container-security/images.txt` |
| Scan Built Container Images — Trivy | Pinned image `aquasec/trivy@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36`, per-image JSON + SARIF + CycloneDX, `node scripts/trivy-jenkins-report.mjs`, archives `container-security/*`, `recordIssues` SARIF |
| Deploy to Test | `docker compose -f docker-compose.yml -f docker-compose.test.yml -p poc1-test up -d`, then health-checks ports 3100–3108 and UI 8091 |
| Smoke Test | `TEST_HOST=host.docker.internal TEST_PORT_OFFSET=100 node tests/smoke-test.mjs` |
| Tenant-Isolation Test | `TEST_HOST=host.docker.internal TEST_PORT_OFFSET=100 node tests/tenant-isolation.mjs` |
| OWASP ZAP Baseline | `docker run --rm -v "$WORKSPACE:/zap/wrk:rw" ghcr.io/zaproxy/zaproxy:stable zap-baseline.py -t http://host.docker.internal:8091 -r zap-report.html` (exit code tolerated — the report is the evidence), then `ls -lh zap-report.html` |
| Post — always | `publishHTML` — "OWASP ZAP Report" on the build page; then POST the deployment record (service, status, commit) to the DORA exporter |

**DORA_URL must be `http://host.docker.internal:3008`** — dora-exporter runs on the Mac host, not in Docker. `http://dora-exporter:3008` fails with `Could not resolve host`.

**Two Jenkinsfile rules that cost a full day of debugging:**

- All `stage` blocks must sit **inside** `stages { }`. A stage placed after the closing `}` of `stages` is rejected by Declarative Pipeline.
- `publishHTML` is a **Groovy pipeline step, not a shell command**. It must live in `post { always { ... } }` directly — never inside an `sh """..."""` block, where the shell reports `publishHTML: command not found` and the DORA post after it never runs.

## Test environment

The test environment is a separate Compose override, so Jenkins never touches the main dev setup:

- File: `docker-compose.test.yml` — port overrides only, plus a `ui` service.
- Project: `poc1-test` (`docker compose -f docker-compose.yml -f docker-compose.test.yml -p poc1-test up -d`).
- App ports: **3100–3108** (main env uses 3000–3008). UI: **8091** (main env uses 8090).
- Postgres host port 55432, Redis 56379, NATS 54222/58222.
- Own Postgres volume `poc1-test-pgdata` — a fresh test DB every run (`down -v` wipes it).
- The UI in the test env runs as a container (`ui/Dockerfile`, `node:24-alpine`, runs `node server.mjs`). Its `SERVICE_HOSTS` env maps each service name to itself, so the UI proxy calls the test-network services instead of `localhost`.
- `ui/server.mjs` reads `SERVICE_HOSTS` into `PORT_TO_HOST` and fetches `http://${PORT_TO_HOST[port] ?? "localhost"}:${port}` — on the Mac with no `SERVICE_HOSTS` set, behaviour is unchanged.

**Never run plain `docker compose down` in Jenkins** — it would stop Jenkins itself (Jenkins is a service in the same Compose file). The Deploy to Test stage only ever touches project `poc1-test`.

## Smoke, tenant-isolation and ZAP tests

### Smoke test — `tests/smoke-test.mjs`

`npm run test:smoke` (or `node tests/smoke-test.mjs`). Env: `TEST_HOST` (default `localhost`), `TEST_PORT_OFFSET` (default `0`; Jenkins passes `100`).

1. Health-check every service (`/healthz`).
2. Create agency → create location → mint location token.
3. Send a lead.
4. Poll contact by lead ID until the contact exists.
5. Poll the workflow execution for that contact until status is `completed`.
6. Poll the carrier inbox until a delivered SMS to the lead phone appears.

Pass = the full user journey works end to end: lead → CRM → workflow → simulated inbox.

### Tenant-isolation test — `tests/tenant-isolation.mjs`

`npm run test:isolation`. Creates Location A and Location B, puts a lead in B, then:

- B's own token reads B's contact → **200**.
- A's token reads B's contact → **403**.
- A's token lists B's contacts → **403**.

Pass = a location token is denied access to another tenant's data.

### OWASP ZAP Baseline

- Target: the test-env UI at `http://host.docker.internal:8091`.
- Image: `ghcr.io/zaproxy/zaproxy:stable`, script `zap-baseline.py`, report `zap-report.html`.
- First pull is ~1 GB; the stage takes 2–5 minutes.
- The report is published with `publishHTML` and appears on the build page as **OWASP ZAP Report** (needs the `htmlpublisher` plugin — see the Dockerfile section).

## DORA metrics

- DORA exporter: http://localhost:3008/v1/dora — deploy frequency, lead time for changes, change failure rate, time to restore. `/metrics` is the Prometheus endpoint.
- Record a deployment: `POST /v1/deployments` with service, status, commit. Record an incident: `POST /v1/incidents`; resolve it: `POST /v1/incidents/:id/resolve`.
- Jenkins records a deployment in `post { always { ... } }` on every build, with `commit` falling back to `'manual'` when `GIT_COMMIT` is empty and `status` from `currentBuild.currentResult`.
- **DORA has no UI of its own — only a JSON API.** Read it with `curl http://localhost:3008/v1/dora`, or build a Prometheus + Grafana dashboard on top of `/metrics` (not built yet).

## Fixes log (2026-12-05 to 2026-12-06)

Every fix below is a change in code, not a repeated manual command. Manual fixes inside a container are lost on recreate.

| Date | What broke | Proper fix in code |
|---|---|---|
| 2026-12-05 | NATS push consumer: `push consumer requires deliver_subject` | `packages/common/src/nats.ts`: `consumerOptions.deliverTo(createInbox())`; fresh start needs `docker compose down -v` to clear the stale durable |
| 2026-12-05 | Healthchecks failed in all 9 Dockerfiles | `RUN apk add --no-cache wget` — `node:24-alpine` has no `wget`. Health route is `/healthz`, never `/health` |
| 2026-12-05 | Postgres `password authentication failed for user "poc"`, contact-crm `/readyz` not ready | Explicit dev-only `.env` with matching `POSTGRES_PASSWORD` + `DATABASE_URL`; fresh start wipes volumes |
| 2026-12-05 | Per-service `npm install` broke the `@poc1/common` workspace link (`ERR_MODULE_NOT_FOUND`) | Root `npm install` in `poc1/` only, once. Services depend on `@poc1/common: file:../../packages/common` |
| 2026-12-05 | Workflow race: lead created, contact not yet in DB, handler threw, JetStream redelivered 5x then dropped the message — SMS never sent | `handleLeadCreated` polls for the contact every 5s up to 120s before throwing; NATS `maxDeliver` 5 → 20, `ackWait` 30s → 60s |
| 2026-12-05 | Carrier inbox was in-memory — a restart wiped delivered messages | Carrier inbox persisted to `inbox.json` and reloaded on startup |
| 2026-12-05 | Jenkins `npm: not found` | Node 24 installed in `jenkins/Dockerfile` (tarball to `/usr/local`) |
| 2026-12-05 | Jenkins `'checkout scm' is only available when using "Multibranch Pipeline" or "Pipeline script from SCM"` | Job is Pipeline script from SCM, Script Path `jenkins/Jenkinsfile` |
| 2026-12-05 | DORA post `Could not resolve host: dora-exporter` | `DORA_URL = 'http://host.docker.internal:3008'` |
| 2026-12-05 | DORA post `commit is required` — `GIT_COMMIT` empty | Fallback to `'manual'` in the post block; status from `currentBuild.currentResult` |
| 2026-12-05 | Docker Build `permission denied ... /var/run/docker.sock` | `user: root` on the Jenkins service in `docker-compose.yml` |
| 2026-12-05 | Docker Build `"/packages/common/package.json": not found` | Build context must be the repo root with `-f`: `docker build -t "poc1-<svc>:latest" -f "services/<svc>/Dockerfile" .` |
| 2026-12-05 | Git fetch failed after switching Jenkins to root — stale workspace, not a git repo | Delete the stale workspace: `docker exec poc1-jenkins sh -c 'rm -rf /var/jenkins_home/workspace/poc1-pipeline*'` — quotes matter, zsh expands an unquoted glob on the Mac |
| 2026-12-05 | Billing unit test flaky: `ledger GET lists entries location-scoped, newest first` | `ORDER BY created_at DESC` only — two entries in the same millisecond tie and Postgres order is not guaranteed. Fix: add `seq bigserial` to `billing.ledger` and `ORDER BY seq DESC` |
| 2026-12-05 | `move-to-git.sh` deleted the repo's `.git` folder | `rsync --delete` without excluding `.git`. Fixed script removes `--delete` and adds `--exclude '.git'` |
| 2026-12-05 | Docker CLI / Node lost on Jenkins container recreate | Everything lives in `jenkins/Dockerfile` — nothing installed manually inside the container |
| 2026-12-06 | `docker-compose.test.yml` contained JavaScript, not YAML | The tenant-isolation test code was pasted into the file by mistake. The file must be the YAML Compose override only |
| 2026-12-06 | `package.json` broken JSON — `npm ci` failed to parse | `test:smoke` / `test:isolation` were added outside the `scripts` object with a stray colon. They must be inside `scripts` |
| 2026-12-06 | `ui/server.mjs`: `SERVICE_HOSTS` edit pasted inside `callService`, `headers` undefined, fetch still used `localhost` | `HOSTS` / `PORT_TO_HOST` live once at the top of the file; `callService` keeps `const headers = { "content-type": "application/json" };` and fetches `http://${PORT_TO_HOST[port] ?? "localhost"}:${port}` |
| 2026-12-06 | `ui/server.mjs`: duplicate `async function callService` line | Two open braces, one close brace — file fails to parse. Keep exactly one function declaration line |
| 2026-12-06 | Jenkinsfile: new stages placed outside `stages { }` | Delete the stray `}` after the Trivy stage; close `stages` after the ZAP stage, before `post {` |
| 2026-12-06 | Jenkinsfile: `publishHTML` inside an `sh """..."""` block | `publishHTML` is a Groovy step. Move it into `post { always { ... } }` before the `script { ... }` DORA block |
| 2026-12-06 | Deploy to Test: `docker: 'compose' is not a docker command` | `docker.io` does not ship the Compose v2 plugin. Install `docker-compose-linux-aarch64` v5.8.1 into `/usr/local/lib/docker/cli-plugins/docker-compose` in `jenkins/Dockerfile` |

Unit tests: 148/148 pass in the VM (common 15, billing 7, calendar 9, carrier 12, contact-crm 21, control-api 14, dora 13, lead-ingest 23, dispatcher 16, workflow 18), including the carrier persistence test.

## What is not done yet

- **Kubernetes (k3d):** services currently run in Docker Compose + npm on the host, NOT in K8s. Next: deploy the same 9 services to k3d.
- **Global control plane / regional failover:** full multi-region failover cannot be done on a Mac. Local simulation only: tenant→region placement, residency check (451 on wrong region), failover controller with 2 k3d namespaces as regions.
- **Calendar / billing / DORA end-to-end demo via UI:** the services exist and are healthy, but booking → complete → review SMS, wallet/ledger and the DORA dashboard have not been demoed end to end via the UI yet.

## Repo layout

```
docker-compose.yml            # Infra: Postgres, Redis, NATS, Jenkins
docker-compose.test.yml       # Test env override: ports 3100-3108, UI 8091, own volumes
jenkins/
  Jenkinsfile                 # Full pipeline (see CI/CD pipeline)
  Dockerfile                  # Jenkins + Node 24 + Compose v2 + Semgrep + gitleaks + plugins
db/migrations/001_control.sql … 006_dora.sql
packages/common/              # logger, auth, redis, NATS, Postgres pool, health routes
services/<name>/              # 9 services, each Fastify + TypeScript
tests/
  smoke-test.mjs              # lead → contact → workflow → SMS in inbox
  tenant-isolation.mjs        # own token 200, cross-tenant 403
ui/
  server.mjs                  # Demo UI, port 8090, server-side proxy (no CORS issue)
  Dockerfile                  # Test-env UI container
start-all.sh / stop-all.sh / logs.sh
.env.example / .env.local     # localhost env for npm run
scripts/
  npm-audit-report.mjs        # SCA report for Jenkins
  trivy-jenkins-report.mjs    # Trivy report for Jenkins
```

## Gitignore and secrets

Never committed: `.env`, `node_modules`, `logs`, `inbox.json`, `dist`, `.DS_Store`. `.env.example` is kept in the repo as the template.

- Repo: `manikcloud/highlevel-poc1` — SSH `git@github.com:manikcloud/highlevel-poc1.git`, HTTPS `https://github.com/manikcloud/highlevel-poc1.git`.
- Local code on the Mac: `~/highlevel-poc1-zip/highlevel-poc1`.
- All tokens in this demo are local dev tokens. The UI stores them in `localStorage` for the local demo only.
