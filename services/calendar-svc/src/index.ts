/**
 * calendar-svc (port 3006): appointments in Postgres (calendar schema) with
 * per-location isolation and NATS appointment.booked / appointment.completed
 * publishes. Boot order matters: ensure streams -> connect NATS -> listen,
 * so /readyz is truthful (it reports postgres + nats readiness).
 */
import "./tracing.ts";
import Fastify from "fastify";
import {
  connectNats,
  createLogger,
  errorHandler,
  getPool,
  initMetrics,
  registerHealthRoutes,
} from "@poc1/common";
import { ensureStreams } from "./streams.ts";
import { registerCalendarRoutes } from "./routes.ts";

const log = createLogger("calendar-svc");
const PORT = Number(process.env.PORT ?? "3006");

async function main(): Promise<void> {
  initMetrics("calendar-svc");
  const pool = getPool("calendar");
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

  // Streams must exist before publishes land anywhere.
  await ensureStreams();
  const nats = await connectNats();
  registerCalendarRoutes(fastify, pool, async (subject, msg) => {
    await nats.publish(subject, msg);
  });
  natsReady = true;

  await fastify.listen({ port: PORT, host: "0.0.0.0" });
  log.info(`calendar-svc listening on ${PORT}`);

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
  log.error("calendar-svc failed to start", { error: String(err) });
  process.exit(1);
});
