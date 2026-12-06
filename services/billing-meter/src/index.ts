/**
 * billing-meter (port 3007): usage ledger + wallet balances in Postgres
 * (billing schema). Publishes nothing to NATS, so /readyz reports postgres
 * only. POST /internal/ledger is intentionally unauthenticated (internal-
 * only — see routes.ts); the wallet/ledger reads are location-scoped.
 */
import "./tracing.ts";
import Fastify from "fastify";
import {
  createLogger,
  errorHandler,
  getPool,
  initMetrics,
  registerHealthRoutes,
} from "@poc1/common";
import { registerBillingRoutes } from "./routes.ts";

const log = createLogger("billing-meter");
const PORT = Number(process.env.PORT ?? "3007");

async function main(): Promise<void> {
  initMetrics("billing-meter");
  const pool = getPool("billing");

  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler(errorHandler);
  registerHealthRoutes(fastify, {
    postgres: async () => {
      await pool.query("SELECT 1");
      return true;
    },
  });
  registerBillingRoutes(fastify, pool);

  await fastify.listen({ port: PORT, host: "0.0.0.0" });
  log.info(`billing-meter listening on ${PORT}`);

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info(`shutting down (${signal})`);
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
  log.error("billing-meter failed to start", { error: String(err) });
  process.exit(1);
});
