/**
 * control-api :3000 — mints agency/company + location tokens and verifies
 * them for every other service (POST /internal/verify). See routes.ts for
 * the auth rules: every minted token is stored and verified by DB lookup.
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
import { registerControlRoutes } from "./routes.ts";

const log = createLogger("control-api");
const PORT = Number(process.env.PORT ?? "3000");

async function main(): Promise<void> {
  initMetrics("control-api");
  const tokenSecret = process.env.TOKEN_SECRET;
  if (!tokenSecret) {
    throw new Error("TOKEN_SECRET is not configured");
  }
  const pool = getPool("control");

  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler(errorHandler);
  registerHealthRoutes(fastify, {
    postgres: async () => {
      await pool.query("SELECT 1");
      return true;
    },
  });
  registerControlRoutes(fastify, pool, { tokenSecret });

  await fastify.listen({ port: PORT, host: "0.0.0.0" });
  log.info(`control-api listening on ${PORT}`);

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
  log.error("control-api failed to start", { error: String(err) });
  process.exit(1);
});
