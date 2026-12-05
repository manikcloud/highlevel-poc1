/**
 * message.send.requested consumer: NATS (at-least-once) -> carrier.
 * Unusable events (missing location/contact/channel/body/key) are acked
 * and published to dlq.message instead of redelivering forever. The
 * idempotency claim inside deliverMessage makes redelivery a no-op.
 */
import { randomUUID } from "node:crypto";
import type { NatsMessage } from "@poc1/common";
import { createLogger } from "@poc1/common";
import type { DispatcherDeps, SendRequest } from "./dispatcher.ts";
import { deliverMessage } from "./dispatcher.ts";
import type { DeliverOutcome } from "./dispatcher.ts";

const log = createLogger("messaging-dispatcher");

/**
 * Durable MUST be service-specific: workflow-engine publishes to
 * message.send.requested but does not consume it; any future consumer of
 * the same subject with the subject-derived durable would compete with
 * this one. Explicit durable, always.
 */
export const DURABLE_SEND_REQUESTED = "poc1-messaging-dispatcher-send-requested";

export interface NatsSubscriber {
  subscribe(
    subject: string,
    handler: (msg: NatsMessage) => Promise<void> | void,
    opts?: { durable?: string },
  ): Promise<void>;
}

/** The message.send.requested subscription, with its explicit durable (index.ts calls this). */
export async function subscribeMessageHandler(
  nats: NatsSubscriber,
  handler: (msg: NatsMessage) => Promise<DeliverOutcome>,
): Promise<void> {
  await nats.subscribe("message.send.requested", async (msg) => {
    await handler(msg);
  }, {
    durable: DURABLE_SEND_REQUESTED,
  });
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function normalizeSendRequest(msg: NatsMessage): SendRequest | null {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return null;
  }
  const record = msg as unknown as Record<string, unknown>;
  const locationId = asNonEmptyString(record.locationId);
  const contactId = asNonEmptyString(record.contactId);
  const channel = asNonEmptyString(record.channel);
  const body = asNonEmptyString(record.body);
  const idempotencyKey = asNonEmptyString(record.idempotencyKey);
  const messageId = asNonEmptyString(record.messageId);
  if (
    !locationId ||
    !contactId ||
    (channel !== "sms" && channel !== "email" && channel !== "whatsapp") ||
    !body ||
    !idempotencyKey ||
    !messageId
  ) {
    return null;
  }
  const to = asNonEmptyString(record.to);
  return {
    locationId,
    contactId,
    channel,
    body,
    idempotencyKey,
    messageId,
    traceId: asNonEmptyString(record.traceId) ?? undefined,
    ...(to ? { to } : {}),
  };
}

export function createMessageHandler(deps: DispatcherDeps) {
  return async function handleSendRequested(msg: NatsMessage): Promise<DeliverOutcome> {
    const req = normalizeSendRequest(msg);
    if (!req) {
      log.warn("message.send.requested: unusable event, sending to DLQ", {
        traceId: typeof msg.traceId === "string" ? msg.traceId : undefined,
      });
      await deps.publish("dlq.message", {
        eventId: randomUUID(),
        locationId:
          typeof msg.locationId === "string" && msg.locationId ? msg.locationId : "unknown",
        traceId: typeof msg.traceId === "string" ? msg.traceId : "unknown",
        at: new Date().toISOString(),
        original: msg,
      });
      return "failed";
    }
    return deliverMessage(deps, req);
  };
}
