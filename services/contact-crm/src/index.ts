/**
 * contact-crm (Step 4): subscribes to lead.created on NATS JetStream and
 * upserts contacts in Postgres with per-location dedupe.
 * Boot order matters: ensure streams -> connect NATS -> subscribe -> listen,
 * so /readyz is truthful (it reports postgres + nats readiness).
 */
import "./tracing.ts";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import {
  connectNats,
  createLogger,
  errorHandler,
  getPool,
  initMetrics,
  registerHealthRoutes,
} from "@poc1/common";
import { ensureStreams } from "./streams.ts";
import { createLeadHandler } from "./consumer.ts";
import { registerContactRoutes } from "./routes.ts";

const log = createLogger("contact-crm");
const PORT = Number(process.env.PORT ?? "3002");

async function main(): Promise<void> {
  initMetrics("contact-crm");
  const pool = getPool("crm");
  let natsReady = false;

  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler(errorHandler);
  registerHealthRoutes(fastify, {
    postgres: async () => {
      await pool.query("SELECT 1");
      return true;
    },
    nats: async () => natsReady,
  });
  registerContactRoutes(fastify, pool);

  // Streams must exist before the durable consumer subscribes.
  await ensureStreams();
  const nats = await connectNats();
  const handle = createLeadHandler({
    pool,
    publishDlq: async (original) => {
      await nats.publish("dlq.lead.created", {
        eventId: randomUUID(),
        locationId:
          typeof original.locationId === "string" && original.locationId
            ? original.locationId
            : "unknown",
        traceId:
          typeof original.traceId === "string" && original.traceId
            ? original.traceId
            : "unknown",
        at: new Date().toISOString(),
        original,
      });
    },
  });
  // Explicit durable: workflow-engine also consumes lead.created — sharing
  // the subject-derived durable would make the two services competing
  // consumers (each event delivered to only one of them).
  await nats.subscribe(
    "lead.created",
    async (msg) => {
      await handle(msg);
    },
    { durable: "poc1-contact-crm-lead-created" },
  );
  natsReady = true;

  await fastify.listen({ port: PORT, host: "0.0.0.0" });
  log.info(`contact-crm listening on ${PORT}`);

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info(`shutting down (${signal})`);
    try {
      await nats.close();
    } catch {
      // Best effort on shutdown.
    }
    try {
      await fastify.close();
    } catch {
      // Best effort on shutdown.
    }
    process.exit(0);
  }
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  log.error("contact-crm failed to start", { error: String(err) });
  process.exit(1);
});
