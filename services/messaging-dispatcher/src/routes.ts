/**
 * messaging-dispatcher HTTP API.
 * POST /v1/locations/:locationId/messages: auth (401/403) -> validate
 * (400) -> idempotency replay (same messageId, no second send) -> claim
 * the key -> enqueue the send asynchronously -> 202 {messageId}.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { ApiError, checkIdempotency, createLogger, requireLocation, storeIdempotency } from "@poc1/common";
import type { DispatcherDeps, SendRequest } from "./dispatcher.ts";
import { deliverMessage } from "./dispatcher.ts";

const log = createLogger("messaging-dispatcher");

const CHANNELS = ["sms", "email", "whatsapp"] as const;

export function registerMessageRoutes(fastify: FastifyInstance, deps: DispatcherDeps): void {
  fastify.post("/v1/locations/:locationId/messages", async (request, reply) => {
    const { locationId } = request.params as { locationId: string };
    await requireLocation(request, locationId);
    const body = (request.body ?? {}) as {
      contactId?: unknown;
      channel?: unknown;
      body?: unknown;
      idempotencyKey?: unknown;
    };
    if (typeof body.contactId !== "string" || body.contactId.trim().length === 0) {
      throw new ApiError(400, "contactId must be a non-empty string");
    }
    if (typeof body.channel !== "string" || !(CHANNELS as readonly string[]).includes(body.channel)) {
      throw new ApiError(400, "channel must be one of sms, email, whatsapp");
    }
    if (typeof body.body !== "string" || body.body.trim().length === 0) {
      throw new ApiError(400, "body must be a non-empty string");
    }
    if (typeof body.idempotencyKey !== "string" || body.idempotencyKey.trim().length === 0) {
      throw new ApiError(400, "idempotencyKey must be a non-empty string");
    }
    const key = body.idempotencyKey as string;
    const existing = await checkIdempotency(locationId, key, deps.redis);
    if (existing !== null) {
      return reply.status(202).send({ messageId: existing });
    }
    const messageId = randomUUID();
    const claimed = await storeIdempotency(locationId, key, messageId, deps.redis);
    if (!claimed) {
      // Lost a race with a concurrent identical request: return the winner's id.
      const winner = await checkIdempotency(locationId, key, deps.redis);
      return reply.status(202).send({ messageId: winner ?? messageId });
    }
    const req: SendRequest = {
      locationId,
      contactId: body.contactId as string,
      channel: body.channel as "sms" | "email" | "whatsapp",
      body: body.body as string,
      idempotencyKey: key,
      messageId,
    };
    // Fire-and-forget: the 202 acknowledges receipt, delivery happens async.
    void deliverMessage(deps, req, { alreadyClaimed: true }).catch((err) => {
      log.error("async send failed", {
        locationId,
        messageId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return reply.status(202).send({ messageId });
  });
}
