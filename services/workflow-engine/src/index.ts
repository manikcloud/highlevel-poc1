/**
 * workflow-engine (port 3003): durable workflow execution.
 * Boot order: pool + redis -> routes -> streams -> NATS subscribe (three
 * explicit durables — see below) -> scheduler tick (1s) -> listen, so
 * /readyz is truthful (postgres + redis + nats).
 *
 * Durables MUST be service-specific: contact-crm also consumes
 * lead.created, and sharing the subject-derived durable would make the two
 * services competing consumers (each event delivered to only one of them).
 */
import "./tracing.ts";
import Fastify from "fastify";
import {
  connectNats,
  createLogger,
  errorHandler,
  getPool,
  getRedisClient,
  initMetrics,
  registerHealthRoutes,
} from "@poc1/common";
import type { NatsMessage } from "@poc1/common";
import { ensureStreams } from "./streams.ts";
import { createWorkflowHandlers, subscribeWorkflowHandlers } from "./consumer.ts";
import { registerWorkflowRoutes } from "./routes.ts";
import { tick } from "./scheduler.ts";
import type { SchedulerRedis } from "./scheduler.ts";

const log = createLogger("workflow-engine");
const PORT = Number(process.env.PORT ?? "3003");
const DEMO_WAIT_SECONDS = Number(process.env.DEMO_WAIT_SECONDS ?? "300");

async function main(): Promise<void> {
  initMetrics("workflow-engine");
  const pool = getPool("workflow");
  const redis = getRedisClient() as unknown as SchedulerRedis;
  let natsReady = false;

  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler(errorHandler);
  registerHealthRoutes(fastify, {
    postgres: async () => {
      await pool.query("SELECT 1");
      return true;
    },
    redis: async () => {
      await redis.get("__health__");
      return true;
    },
    nats: async () => natsReady,
  });
  registerWorkflowRoutes(fastify, { pool, redis });

  await ensureStreams();
  const nats = await connectNats();

  const publishDlq = async (msg: NatsMessage): Promise<void> => {
    await nats.publish("dlq.workflow.step", msg);
  };
  const handlers = createWorkflowHandlers({
    pool,
    redis,
    publish: async (subject, msg) => {
      await nats.publish(subject, msg);
    },
    demoWaitSeconds: DEMO_WAIT_SECONDS,
  });

  await subscribeWorkflowHandlers(nats, handlers);
  natsReady = true;

  const timer = setInterval(() => {
    void tick({
      pool,
      redis,
      publish: async (subject, msg) => {
        await nats.publish(subject, msg);
      },
      publishDlq,
    }).catch((err) => {
      log.error("scheduler tick failed", { error: String(err) });
    });
  }, 1000);
  timer.unref();

  await fastify.listen({ port: PORT, host: "0.0.0.0" });
  log.info(`workflow-engine listening on ${PORT}`);

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info(`shutting down (${signal})`);
    clearInterval(timer);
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
  log.error("workflow-engine failed to start", { error: String(err) });
  process.exit(1);
});
