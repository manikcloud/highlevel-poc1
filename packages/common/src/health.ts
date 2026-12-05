import type { FastifyInstance } from "fastify";
import { incCounter, renderMetrics } from "./metrics.ts";

export type HealthCheck = () => boolean | Promise<boolean>;
export type HealthChecks = Record<string, HealthCheck>;

/**
 * GET /healthz — always 200 {status: "ok"}.
 * GET /readyz — 200 {status: "ready"} only when every check passes,
 *   otherwise 503 {status: "not_ready", failed: [...names]}.
 * GET /metrics — plain-text counters (process uptime + incCounter registry).
 */
export function registerHealthRoutes(fastify: FastifyInstance, checks: HealthChecks = {}): void {
  fastify.get("/healthz", async () => {
    return { status: "ok" };
  });

  fastify.get("/readyz", async (_request, reply) => {
    const failed: string[] = [];
    for (const [name, check] of Object.entries(checks)) {
      let ok = false;
      try {
        ok = await check();
      } catch {
        ok = false;
      }
      if (!ok) {
        failed.push(name);
      }
    }
    if (failed.length > 0) {
      return reply.status(503).send({ status: "not_ready", failed });
    }
    return { status: "ready" };
  });

  fastify.get("/metrics", async (_request, reply) => {
    incCounter("http_requests_total", { route: "/metrics", method: "GET" });
    return reply.type("text/plain; version=0.0.4").send(renderMetrics());
  });
}
