/**
 * carrier-simulator (port 3005): in-memory fake carrier, NO AUTH, local demo
 * only (see simulator.ts). No backing infra, so /readyz carries no checks
 * (registerHealthRoutes with no checks); /healthz + /metrics come from
 * the same helper.
 */
import "./tracing.ts";
import { join } from "node:path";
import Fastify from "fastify";
import { createLogger, errorHandler, initMetrics, registerHealthRoutes } from "@poc1/common";
import { createSimulator } from "./simulator.ts";
import { registerSimulatorRoutes } from "./routes.ts";

const log = createLogger("carrier-simulator");
const PORT = Number(process.env.PORT ?? "3005");

async function main(): Promise<void> {
  initMetrics("carrier-simulator");
  // v5: inbox survives restarts. CARRIER_INBOX_FILE overrides the default
  // inbox.json in the service's working directory (start-all.sh runs the
  // service from services/carrier-simulator, so it lands there).
  const inboxFile = process.env.CARRIER_INBOX_FILE ?? join(process.cwd(), "inbox.json");
  const sim = createSimulator({ inboxFile });
  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler(errorHandler);
  // No backing infra: bare call — /healthz + /readyz (no checks) + /metrics.
  registerHealthRoutes(fastify);
  registerSimulatorRoutes(fastify, sim);

  await fastify.listen({ port: PORT, host: "0.0.0.0" });
  log.info(`carrier-simulator listening on ${PORT}`);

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
  log.error("carrier-simulator failed to start", { error: String(err) });
  process.exit(1);
});
