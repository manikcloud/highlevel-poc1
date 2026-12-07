# Multi-tenant Messaging & Workflow Lab

An independent community learning project for building and operating a small event-driven system. Run it locally to practice tenant isolation, durable workflows, CI/CD, and observability.

## What you can try

```mermaid
flowchart LR
    Lead[Lead intake] --> Queue[NATS JetStream]
    Queue --> CRM[CRM contact]
    Queue --> Workflow[Durable workflow]
    Workflow --> Messaging[Messaging dispatcher]
    Messaging --> Inbox[Simulated inbox]
```

Each agency can have multiple locations. Location tokens scope access to a tenant's records. The demo uses PostgreSQL for persistent state, Redis for rate limits and timers, and NATS JetStream for events. Messages go to a simulated inbox.

## Quick start

Use Docker with Compose, Git, and Node.js 24. From your own clone, run:

```sh
git clone https://github.com/manikcloud/highlevel-poc1.git
cd highlevel-poc1
docker compose up -d --build --wait \
  control-api lead-ingest contact-crm workflow-engine \
  messaging-dispatcher carrier-simulator calendar-svc \
  billing-meter dora-exporter
```

The local Compose defaults are sufficient for a fresh checkout. See [`.env.example`](.env.example) for configuration.

| Try this | Command or URL |
| --- | --- |
| Check the first service | [Control API health](http://localhost:3000/healthz) |
| Run the lead-to-message flow | `npm run test:smoke` |
| Verify tenant isolation | `npm run test:isolation` |
| Open the demo UI | Run `node ui/server.mjs`, then open [localhost:8090](http://localhost:8090/) |
| Run local code checks | `npm ci`, then `npm run typecheck` and `npm test` |

In the demo UI, create an agency and location, mint a location token, and submit a sample lead. Then look up the contact, workflow execution, and simulated messages.

## Operate and explore

| Guide | What it covers |
| --- | --- |
| [Observability](observability/README.md) | Prometheus, Alloy, Loki, Tempo, and Grafana. Includes local links and a walkthrough that follows one lead through metrics, logs, and traces. |
| [Jenkins pipeline](jenkins/README.md) | Jenkins setup, test reports, security findings, image scans, software inventories, and build-based DORA metrics. |
| [Service contract](CONTRACT.md) | Service boundaries, API routes, storage, and event contracts. |
| [Build notes](BUILD-LOG.md) | Decisions and lessons from implementing the lab. |

Keep local credentials in environment variables or an ignored `.env`. For community contributions, open an issue or pull request with a short description and steps to reproduce or test the change.
