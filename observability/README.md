# HighLevel observability

```mermaid
flowchart LR
    App["Nine HighLevel containers"] -->|"HTTP /metrics"| Prometheus
    App -->|"Docker stdout"| Alloy
    Alloy --> Loki
    App -->|"OTLP HTTP traces"| Tempo
    Prometheus --> Grafana
    Loki --> Grafana
    Tempo --> Grafana
```

## Run in Docker Desktop or SBX

From the repository root, create the application network by starting the infrastructure, then start the telemetry stack and the application containers:

```sh
docker compose up -d postgres redis nats
docker compose -f docker-compose.observability.yml up -d
OTEL_EXPORTER_OTLP_ENDPOINT=http://tempo:4318 docker compose up -d --build \
  control-api lead-ingest contact-crm workflow-engine messaging-dispatcher \
  carrier-simulator calendar-svc billing-meter dora-exporter
```

The observability project joins the existing `poc1` network for scraping and trace ingestion. Tempo initializes its named volume before starting as UID 10001. Alloy discovers only the nine application services in the `poc1` Compose project. Its Docker socket mount is intended for the local development daemon.

## Verify with one lead

Run `npm run test:smoke` to generate a lead, CRM record, workflow execution, and simulated delivery.

- **Metrics** — Open [Prometheus targets](http://localhost:9090/targets). All nine `poc1-services` targets should be up. The Grafana dashboard shows request rates, latency, and DORA time series when data exists.
- **Logs** — In [Grafana](http://localhost:3009/), open **Explore → Loki** and run `{job="poc1-services",service="lead-ingest"}`. Search by the lead ID to find its `traceId`.
- **Traces** — In **Explore → Tempo**, look up that trace ID. Tempo's readiness endpoint is [localhost:3200/ready](http://localhost:3200/ready).

The Docker observability setup collects logs from application containers. The host-based `start-all.sh` still writes local process logs to `logs/`.
