# HighLevel observability

Use this guide to explain the stack and follow one test lead through metrics, logs, and traces. The same workflow works on Docker Desktop or inside the SBX microVM.

| Component | What it does in this project | Where to look |
| --- | --- | --- |
| **Prometheus** (`poc1-prometheus`) | Pulls numeric time series from each service's `/metrics` endpoint, such as request counts and latency. | [Targets and scrape errors](http://localhost:9090/targets?pool=poc1-services) · [PromQL query UI](http://localhost:9090/query) |
| **Grafana Alloy** (`poc1-alloy`) | Discovers the nine app containers, reads Docker stdout, and forwards their logs to Loki. It adds labels such as `service` so you can filter by app. | [Alloy component health](http://localhost:12345/). Check `loki.source.docker.poc1` and `loki.write.local`. |
| **Loki** (`poc1-loki`) | Stores application logs so you can search for a particular event, lead ID, or trace ID. | [Loki logs in Grafana Explore](http://localhost:3009/explore?schemaVersion=1&panes=%7B%22logs%22%3A%7B%22datasource%22%3A%22loki%22%2C%22queries%22%3A%5B%7B%22refId%22%3A%22A%22%2C%22datasource%22%3A%7B%22type%22%3A%22loki%22%2C%22uid%22%3A%22loki%22%7D%2C%22expr%22%3A%22%7Bjob%3D%5C%22poc1-services%5C%22%7D%22%2C%22queryType%22%3A%22range%22%7D%5D%2C%22range%22%3A%7B%22from%22%3A%22now-1h%22%2C%22to%22%3A%22now%22%7D%7D%7D&orgId=1) · [Loki readiness](http://localhost:3100/ready) |
| **Tempo** (`poc1-tempo`) | Receives OpenTelemetry spans over OTLP HTTP on port `4318` and lets you retrieve a trace by ID. A span is one timed operation within the trace. | [Grafana Explore](http://localhost:3009/explore) → **Tempo** · [Tempo readiness](http://localhost:3200/ready) |
| **Grafana** (`poc1-grafana`) | Queries Prometheus, Loki, and Tempo. The dashboard shows trends. Explore lets you investigate a service or request. | [POC1 Overview](http://localhost:3009/d/poc1-overview) · [Explore](http://localhost:3009/explore) |
| **Tempo initializer** (`tempo-init`) | Prepares the named storage volume for Tempo's non-root user. | Docker Desktop → **Containers → poc1-observability**. `Exited (0)` means initialization succeeded. |

```mermaid
flowchart LR
    App["HighLevel application containers"] -->|"HTTP /metrics"| Prometheus
    App -->|"Docker stdout"| Alloy
    Alloy --> Loki
    App -->|"OpenTelemetry spans over OTLP HTTP"| Tempo
    Prometheus --> Grafana
    Loki --> Grafana
    Tempo --> Grafana
```

**How the wiring works.** The app exports metrics and writes structured JSON logs. Its shared OpenTelemetry code instruments HTTP, PostgreSQL, Redis, and outbound fetch calls. NATS carries trace context between asynchronous services. Prometheus reaches app names such as `lead-ingest:3001` through Docker Compose DNS on the shared `poc1` network. The browser links above use Mac ports. The app containers use `http://tempo:4318` inside Docker.

## Run in Docker Desktop or SBX

From the repository root, start infrastructure to create the application network, then start the telemetry stack and the app containers.

```sh
docker compose up -d postgres redis nats
docker compose -f docker-compose.observability.yml up -d
OTEL_EXPORTER_OTLP_ENDPOINT=http://tempo:4318 docker compose up -d --build \
  control-api lead-ingest contact-crm workflow-engine messaging-dispatcher \
  carrier-simulator calendar-svc billing-meter dora-exporter
```

Alloy reads the local Docker daemon through its socket mount. The app containers provide the observed workload for this guide. The host-based `start-all.sh` writes Node process logs separately to `logs/`. When testing the container setup, check that an older host run has released its NATS subscriptions.

## Follow one test lead

1. **Check scrape health.** Open [Prometheus Targets](http://localhost:9090/targets?pool=poc1-services). Expect nine `UP` targets under `poc1-services` after startup and the next scrape. Each `UP` means Prometheus successfully read that service's metrics endpoint.
2. **Generate a request.** Run `npm run test:smoke` from the repository root in the environment running the app stack. The test prints a lead ID, checks that CRM stored the lead, waits for the workflow to finish, and verifies SMS delivery to the simulated inbox.
3. **Find the event in Loki.** Open [Grafana Explore](http://localhost:3009/explore), select **Loki** and **Last 1 hour**, paste the query below, and click **Run query**. Replace `LEAD_ID` with the value printed by the smoke test. Expand the matching entry and copy its `traceId`.
4. **Open the trace in Tempo.** In Explore, select **Tempo**, choose **TraceQL**, paste the trace ID from the Loki log, and click **Run query**. [Grafana trace ID lookup](https://grafana.com/docs/grafana/latest/datasources/tempo/query-editor/traceql-editor/#query-by-traceid) Inspect the spans to see which services and operations took part. The trace ID ties the log to the same request.
5. **Compare with metrics.** Open [POC1 Overview](http://localhost:3009/d/poc1-overview) to see service availability, request rates, and latency. Metrics show aggregate behavior over time. The individual lead is easiest to follow through its logs and trace.

```logql
{job="poc1-services", service="lead-ingest"} |= "LEAD_ID"
```

## What to say in an interview

> I ran an observability stack beside a nine-service Docker Compose application. Prometheus scraped the services by Docker DNS name. Alloy collected container logs and forwarded them to Loki. OpenTelemetry sent traces to Tempo and carried trace context across NATS. I verified the setup by submitting a lead, finding its log, and opening the same trace in Grafana.

If an interviewer asks how you troubleshoot, start with [Prometheus Targets](http://localhost:9090/targets?pool=poc1-services) and its **Last Error** column. For missing logs, check [Alloy component health](http://localhost:12345/) and confirm the service emitted a log in the selected time range. For a missing trace, check [Tempo readiness](http://localhost:3200/ready), the application's OTLP endpoint, and whether the lead log has a trace ID. A container can be running while its telemetry path is broken.
