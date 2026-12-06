/**
 * lead-ingest (Step 3): POST /v1/locations/:locationId/leads -> publish
 * lead.created on NATS JetStream. Boot order: connect NATS, register
 * routes, then listen, so /readyz is truthful (it reports redis + nats).
 * No Postgres in this service.
 */
import "./tracing.ts";
import Fastify from "fastify";
import {
  connectNats,
  createLogger,
  errorHandler,
  getRedisClient,
  initMetrics,
  registerHealthRoutes,
} from "@poc1/common";
import { registerLeadRoutes } from "./routes.ts";

const log = createLogger("lead-ingest");
const PORT = Number(process.env.PORT ?? "3001");

async function main(): Promise<void> {
  initMetrics("lead-ingest");
  const redis = getRedisClient();
  let natsReady = false;

  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler(errorHandler);
  registerHealthRoutes(fastify, {
    redis: async () => {
      try {
        // ioredis queues commands while disconnected, so bound the probe:
        // a slow/missing Redis must report not-ready, not hang /readyz.
        await Promise.race([
          redis.get("readyz:ping"),
          new Promise<never>((_resolve, reject) => {
            setTimeout(() => reject(new Error("redis probe timeout")), 1000);
          }),
        ]);
        return true;
      } catch {
        return false;
      }
    },
    nats: async () => natsReady,
  });

  const nats = await connectNats();
  registerLeadRoutes(fastify, { redis, nats });
  natsReady = true;

  await fastify.listen({ port: PORT, host: "0.0.0.0" });
  log.info(`lead-ingest listening on ${PORT}`);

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
  log.error("lead-ingest failed to start", { error: String(err) });
  process.exit(1);
});
