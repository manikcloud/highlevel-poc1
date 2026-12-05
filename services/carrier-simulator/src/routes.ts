/**
 * carrier-simulator routes. NO AUTH (local demo only — see simulator.ts).
 * POST /send always answers 200: the outcome is in the {status, reason?}
 * body, never in the HTTP status code.
 */
import type { FastifyInstance } from "fastify";
import { ApiError } from "@poc1/common";
import type { Simulator } from "./simulator.ts";

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function registerSimulatorRoutes(fastify: FastifyInstance, sim: Simulator): void {
  fastify.post("/sim/config", async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    if (body.failureRate !== undefined) {
      if (typeof body.failureRate !== "number" || body.failureRate < 0 || body.failureRate > 1) {
        throw new ApiError(400, "failureRate must be a number between 0 and 1");
      }
      patch.failureRate = body.failureRate;
    }
    if (body.latencyMs !== undefined) {
      if (typeof body.latencyMs !== "number" || body.latencyMs < 0) {
        throw new ApiError(400, "latencyMs must be a number >= 0");
      }
      patch.latencyMs = body.latencyMs;
    }
    if (body.rejectA2P !== undefined) {
      if (typeof body.rejectA2P !== "boolean") {
        throw new ApiError(400, "rejectA2P must be a boolean");
      }
      patch.rejectA2P = body.rejectA2P;
    }
    return { config: sim.setConfig(patch) };
  });

  fastify.post("/send", async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const to = asNonEmptyString(body.to);
    const channel = asNonEmptyString(body.channel);
    const messageBody = asNonEmptyString(body.body);
    const messageId = asNonEmptyString(body.messageId);
    const locationId = asNonEmptyString(body.locationId);
    if (!to || !channel || !messageBody || !messageId || !locationId) {
      throw new ApiError(400, "to, channel, body, messageId and locationId are required");
    }
    return sim.send({ to, channel, body: messageBody, messageId, locationId });
  });

  fastify.get("/inbox", async () => {
    return { messages: sim.listInbox() };
  });

  fastify.get("/inbox/:messageId", async (request) => {
    const { messageId } = request.params as { messageId: string };
    const message = sim.findInbox(messageId);
    if (!message) {
      throw new ApiError(404, "message not found in inbox");
    }
    return { message };
  });
}
