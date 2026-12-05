/**
 * dora-exporter routes (CONTRACT.md :3008).
 *
 * Auth: NONE on this service's routes. DORA data is ops data, not tenant
 * data, and this is a local demo — document that, do not add auth here.
 *
 * /healthz, /readyz and /metrics are hand-rolled in this file instead of
 * common's registerHealthRoutes: that helper owns /metrics with counters
 * only, and dora needs its gauge series (dora_deployment_frequency,
 * dora_lead_time_seconds, dora_change_failure_rate,
 * dora_time_to_restore_seconds, dora_deployments_total,
 * dora_incidents_total) on the same path. /healthz and /readyz behave
 * exactly like the helper's versions.
 *
 * POST /v1/incidents/:id/resolve: 404 when the incident is unknown, 400
 * when it is already resolved (chosen rule — documented here).
 * LLD-10 targets are documentation only; nothing gates on them.
 */
import type { FastifyInstance } from "fastify";
import { ApiError, createLogger, incCounter, renderMetrics } from "@poc1/common";
import type { PoolLike } from "./store.ts";
import {
  findIncidentById,
  listDeployments,
  listIncidents,
  recordDeployment,
  recordIncident,
  resolveIncident,
} from "./store.ts";
import { computeDoraMetrics } from "./dora.ts";
import type { DoraMetrics } from "./dora.ts";

const log = createLogger("dora-exporter");

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Parse an ISO date string; returns the normalized ISO string or null. */
function parseIsoDate(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return null;
  }
  return new Date(ms).toISOString();
}

async function loadMetrics(pool: PoolLike): Promise<DoraMetrics> {
  const deployments = await listDeployments(pool);
  const incidents = await listIncidents(pool);
  return computeDoraMetrics(deployments, incidents);
}

export function registerDoraRoutes(fastify: FastifyInstance, pool: PoolLike): void {
  fastify.get("/healthz", async () => {
    return { status: "ok" };
  });

  fastify.get("/readyz", async (_request, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ready" };
    } catch {
      return reply.status(503).send({ status: "not_ready", failed: ["postgres"] });
    }
  });

  fastify.get("/metrics", async (_request, reply) => {
    incCounter("http_requests_total", { route: "/metrics", method: "GET" });
    const metrics = await loadMetrics(pool);
    const lines = [
      renderMetrics().trimEnd(),
      "# HELP dora_deployment_frequency Successful deployments in the last 24 hours (per day)",
      "# TYPE dora_deployment_frequency gauge",
      `dora_deployment_frequency ${metrics.deployFrequencyPerDay}`,
      "# HELP dora_lead_time_seconds Median lead time of successful deployments in seconds",
      "# TYPE dora_lead_time_seconds gauge",
      `dora_lead_time_seconds ${metrics.leadTimeSeconds}`,
      "# HELP dora_change_failure_rate Failed deployments divided by all deployments",
      "# TYPE dora_change_failure_rate gauge",
      `dora_change_failure_rate ${metrics.changeFailureRate}`,
      "# HELP dora_time_to_restore_seconds Median time to restore resolved incidents in seconds",
      "# TYPE dora_time_to_restore_seconds gauge",
      `dora_time_to_restore_seconds ${metrics.timeToRestoreSeconds}`,
      "# HELP dora_deployments_total Total deployments recorded",
      "# TYPE dora_deployments_total counter",
      `dora_deployments_total ${metrics.deployments}`,
      "# HELP dora_incidents_total Total incidents recorded",
      "# TYPE dora_incidents_total counter",
      `dora_incidents_total ${metrics.incidents}`,
    ];
    return reply.type("text/plain; version=0.0.4").send(lines.join("\n") + "\n");
  });

  fastify.post("/v1/deployments", async (request, reply) => {
    const body = request.body as {
      service?: unknown;
      commit?: unknown;
      status?: unknown;
      startedAt?: unknown;
      finishedAt?: unknown;
    } | undefined;
    if (!body || !isNonEmptyString(body.service)) {
      throw new ApiError(400, "service is required");
    }
    if (!isNonEmptyString(body.commit)) {
      throw new ApiError(400, "commit is required");
    }
    if (body.status !== "success" && body.status !== "failure") {
      throw new ApiError(400, 'status must be "success" or "failure"');
    }
    const startedAt = parseIsoDate(body.startedAt);
    const finishedAt = parseIsoDate(body.finishedAt);
    if (!startedAt || !finishedAt) {
      throw new ApiError(400, "startedAt and finishedAt must be ISO dates");
    }
    const deployment = await recordDeployment(pool, {
      service: body.service.trim(),
      commit: body.commit.trim(),
      status: body.status,
      startedAt,
      finishedAt,
    });
    log.info("deployment recorded", {
      service: deployment.service,
      status: deployment.status,
    });
    return reply.status(201).send({
      id: deployment.id,
      service: deployment.service,
      commit: deployment.commit,
      status: deployment.status,
      startedAt: deployment.startedAt,
      finishedAt: deployment.finishedAt,
    });
  });

  fastify.post("/v1/incidents", async (request, reply) => {
    const body = request.body as {
      service?: unknown;
      title?: unknown;
      startedAt?: unknown;
      resolvedAt?: unknown;
    } | undefined;
    if (!body || !isNonEmptyString(body.service)) {
      throw new ApiError(400, "service is required");
    }
    if (!isNonEmptyString(body.title)) {
      throw new ApiError(400, "title is required");
    }
    const startedAt = parseIsoDate(body.startedAt);
    if (!startedAt) {
      throw new ApiError(400, "startedAt must be an ISO date");
    }
    let resolvedAt: string | null = null;
    if (body.resolvedAt !== undefined && body.resolvedAt !== null) {
      resolvedAt = parseIsoDate(body.resolvedAt);
      if (!resolvedAt) {
        throw new ApiError(400, "resolvedAt must be an ISO date");
      }
    }
    const incident = await recordIncident(pool, {
      service: body.service.trim(),
      title: body.title.trim(),
      startedAt,
      resolvedAt,
    });
    log.info("incident recorded", { service: incident.service, id: incident.id });
    return reply.status(201).send({
      id: incident.id,
      service: incident.service,
      title: incident.title,
      startedAt: incident.startedAt,
      resolvedAt: incident.resolvedAt,
    });
  });

  fastify.post("/v1/incidents/:id/resolve", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { resolvedAt?: unknown } | undefined;
    const resolvedAt = parseIsoDate(body?.resolvedAt);
    if (!resolvedAt) {
      throw new ApiError(400, "resolvedAt must be an ISO date");
    }
    const incident = await findIncidentById(pool, id);
    if (!incident) {
      throw new ApiError(404, "incident not found");
    }
    if (incident.resolvedAt !== null) {
      throw new ApiError(400, "incident is already resolved");
    }
    const resolved = await resolveIncident(pool, id, resolvedAt);
    if (!resolved) {
      throw new ApiError(404, "incident not found");
    }
    log.info("incident resolved", { id: resolved.id, service: resolved.service });
    return reply.send({
      id: resolved.id,
      service: resolved.service,
      title: resolved.title,
      startedAt: resolved.startedAt,
      resolvedAt: resolved.resolvedAt,
    });
  });

  fastify.get("/v1/dora", async () => {
    return loadMetrics(pool);
  });
}
