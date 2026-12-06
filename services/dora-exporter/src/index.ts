/**
 * dora-exporter :3008 — records deployments + incidents and computes the
 * four DORA metrics for GET /v1/dora and GET /metrics. See routes.ts for
 * the no-auth rule and jenkins.ts for the best-effort Jenkins poller.
 */
import "./tracing.ts";
import Fastify from "fastify";
import {
  createLogger,
  errorHandler,
  getPool,
  initMetrics,
} from "@poc1/common";
import { registerDoraRoutes } from "./routes.ts";
import { createJenkinsPoller } from "./jenkins.ts";
import { recordDeployment } from "./store.ts";

const log = createLogger("dora-exporter");
const PORT = Number(process.env.PORT ?? "3008");

async function main(): Promise<void> {
  initMetrics("dora-exporter");
  const pool = getPool("dora");

  const fastify = Fastify({ logger: false });
  fastify.setErrorHandler(errorHandler);
  registerDoraRoutes(fastify, pool);

  // Best-effort only: a missing/unreachable Jenkins never blocks boot or
  // the DORA endpoints (see jenkins.ts).
  const jenkins = createJenkinsPoller({
    jenkinsUrl: process.env.JENKINS_URL,
    recordDeployment: async (input) => {
      await recordDeployment(pool, input);
    },
  });

  await fastify.listen({ port: PORT, host: "0.0.0.0" });
  log.info(`dora-exporter listening on ${PORT}`);
  jenkins.start();

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info(`shutting down (${signal})`);
    jenkins.stop();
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
  log.error("dora-exporter failed to start", { error: String(err) });
  process.exit(1);
});
