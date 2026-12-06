/**
 * messaging-dispatcher (port 3004): consumes message.send.requested and
 * delivers via carrier-simulator, with per-tenant concurrency, STOP
 * suppression, retries + DLQ, delivery receipts and best-effort billing.
 * No Postgres in this service (no PG_SCHEMA).
 * Boot order: redis -> routes -> streams -> NATS subscribe (explicit
 * durable) -> listen, so /readyz is truthful (redis + nats).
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
import { ensureStreams } from "./streams.ts";
import { createMessageHandler, subscribeMessageHandler } from "./consumer.ts";
import { registerMessageRoutes } from "./routes.ts";
import { fetchContact } from "./contact.ts";
import { PerLocationSemaphore } from "./semaphore.ts";
import { MAX_CONCURRENT_PER_LOCATION } from "./dispatcher.ts";
import type { DispatcherDeps } from "./dispatcher.ts";

const log = createLogger("messaging-dispatcher");
const PORT = Number(process.env.PORT ?? "3004");

async function main(): Promise<void> {
  initMetrics("messaging-dispatcher");
  const redis = getRedisClient();
  let natsReady = false;

  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler(errorHandler);
  registerHealthRoutes(fastify, {
    redis: async () => {
      await redis.get("__health__");
      return true;
    },
    nats: async () => natsReady,
  });

  const carrierUrl = process.env.CARRIER_URL;
  if (!carrierUrl) {
    throw new Error("CARRIER_URL is not configured");
  }
  const billingUrl = process.env.BILLING_URL ?? null;
  const contactCrmUrl = process.env.CONTACT_CRM_URL;
  if (!contactCrmUrl) {
    throw new Error("CONTACT_CRM_URL is not configured");
  }

  // Set after NATS connects; the route closure reads it lazily so the
  // fire-and-forget send can publish.
  let publishFn: DispatcherDeps["publish"] | null = null;
  const semaphore = new PerLocationSemaphore(MAX_CONCURRENT_PER_LOCATION);
  const deps: DispatcherDeps = {
    redis,
    publish: async (subject, msg) => {
      if (!publishFn) {
        throw new Error("nats not connected yet");
      }
      await publishFn(subject, msg);
    },
    fetchContact: (locationId, contactId) => fetchContact(locationId, contactId, fetch, contactCrmUrl),
    carrierUrl,
    billingUrl,
    semaphore,
  };
  registerMessageRoutes(fastify, deps);

  await ensureStreams();
  const nats = await connectNats();
  publishFn = async (subject, msg) => {
    await nats.publish(subject, msg);
  };
  const handle = createMessageHandler(deps);
  await subscribeMessageHandler(nats, handle);
  natsReady = true;

  await fastify.listen({ port: PORT, host: "0.0.0.0" });
  log.info(`messaging-dispatcher listening on ${PORT}`);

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
  log.error("messaging-dispatcher failed to start", { error: String(err) });
  process.exit(1);
});
