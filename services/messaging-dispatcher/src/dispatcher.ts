/**
 * Core send pipeline, shared by the HTTP route and the NATS consumer.
 *
 * Order: resolve `to` (contact lookup, retried) → STOP suppression →
 * idempotency claim (SET NX) → per-location concurrency slot → carrier
 * attempts (exponential backoff + jitter, max 3) → delivered receipt +
 * best-effort billing. Failures after the last attempt publish BOTH
 * dlq.message and message.failed.
 *
 * STOP: Redis key `stop:{locationId}:{to}` — any value present means the
 * recipient opted out. Suppressed sends publish message.failed with
 * reason "suppressed_stop" and never touch the carrier or the DLQ.
 *
 * Billing is best-effort: a billing failure is logged and delivery still
 * counts — billing must never block delivery.
 */
import { randomUUID } from "node:crypto";
import { checkIdempotency, createLogger, incCounter, storeIdempotency } from "@poc1/common";
import type { NatsMessage, RedisClientLike } from "@poc1/common";
import type { ContactRef } from "./contact.ts";
import { ContactLookupError } from "./contact.ts";
import { PerLocationSemaphore } from "./semaphore.ts";

const log = createLogger("messaging-dispatcher");

export const MAX_SEND_ATTEMPTS = 3;
export const MAX_CONCURRENT_PER_LOCATION = 5;

export type Channel = "sms" | "email" | "whatsapp";

export interface SendRequest {
  locationId: string;
  contactId: string;
  channel: Channel;
  body: string;
  idempotencyKey: string;
  messageId: string;
  traceId?: string;
  /** Fallback `to` address, used only when the contact lookup fails. */
  to?: string;
}

export type DeliverOutcome = "delivered" | "failed" | "suppressed" | "duplicate";

export interface DispatcherDeps {
  redis: RedisClientLike;
  publish: (subject: string, msg: NatsMessage) => Promise<void>;
  fetchContact: (locationId: string, contactId: string) => Promise<ContactRef | null>;
  carrierUrl: string;
  billingUrl: string | null;
  fetchImpl?: typeof fetch;
  semaphore?: PerLocationSemaphore;
  /** Sleep between attempts; tests inject an immediate one. */
  sleep?: (ms: number) => Promise<void>;
  /** Jitter source; tests inject a constant. */
  random?: () => number;
  maxAttempts?: number;
  /** Base backoff in ms (attempt n waits base * 2^(n-1) + jitter). */
  backoffBaseMs?: number;
  nowFn?: () => Date;
}

function envelope(deps: DispatcherDeps, req: SendRequest): NatsMessage {
  return {
    eventId: randomUUID(),
    locationId: req.locationId,
    traceId: req.traceId ?? `msg:${req.messageId}`,
    at: (deps.nowFn ?? (() => new Date()))().toISOString(),
  };
}

function receipt(deps: DispatcherDeps, req: SendRequest, status: string, reason?: string): NatsMessage {
  const msg: NatsMessage = {
    ...envelope(deps, req),
    messageId: req.messageId,
    locationId: req.locationId,
    contactId: req.contactId,
    channel: req.channel,
    status,
    at: (deps.nowFn ?? (() => new Date()))().toISOString(),
  };
  if (reason) {
    msg.reason = reason;
  }
  return msg;
}

function backoffMs(deps: DispatcherDeps, attempt: number): number {
  const base = deps.backoffBaseMs ?? 500;
  const jitter = Math.floor((deps.random ?? Math.random)() * 500);
  return base * Math.pow(2, attempt - 1) + jitter;
}

async function postBilling(deps: DispatcherDeps, req: SendRequest): Promise<void> {
  if (!deps.billingUrl) {
    return;
  }
  try {
    const fetchImpl = deps.fetchImpl ?? fetch;
    await fetchImpl(`${deps.billingUrl.replace(/\/$/, "")}/internal/ledger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        locationId: req.locationId,
        refId: req.messageId,
        type: req.channel,
        units: 1,
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    // Best-effort: never block delivery on billing.
    log.warn("billing ledger post failed (best-effort, continuing)", {
      locationId: req.locationId,
      traceId: req.traceId,
      messageId: req.messageId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Resolves the `to` address: phone for sms/whatsapp, email for email.
 * Retries the contact lookup with backoff (maxAttempts); throws
 * ContactLookupError when the contact still cannot be resolved. Falls
 * back to req.to when the lookup fails and a `to` was supplied.
 */
async function resolveTo(deps: DispatcherDeps, req: SendRequest): Promise<string> {
  const maxAttempts = deps.maxAttempts ?? MAX_SEND_ATTEMPTS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let contact: ContactRef | null;
    try {
      contact = await deps.fetchContact(req.locationId, req.contactId);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxAttempts) {
        await sleep(backoffMs(deps, attempt));
      }
      continue;
    }
    if (contact === null) {
      lastError = new ContactLookupError(
        `contact ${req.contactId} not found in location ${req.locationId}`,
        404,
      );
      if (attempt < maxAttempts) {
        await sleep(backoffMs(deps, attempt));
      }
      continue;
    }
    const to = req.channel === "email" ? contact.email : contact.phone;
    if (!to) {
      throw new ContactLookupError(
        `contact ${req.contactId} has no ${req.channel === "email" ? "email" : "phone"} address`,
        0,
      );
    }
    return to;
  }
  if (req.to) {
    log.warn("contact lookup failed, using supplied to address", {
      locationId: req.locationId,
      traceId: req.traceId,
      contactId: req.contactId,
      error: lastError?.message,
    });
    return req.to;
  }
  throw lastError ?? new ContactLookupError("contact lookup failed", 0);
}

async function callCarrier(
  deps: DispatcherDeps,
  req: SendRequest,
  to: string,
): Promise<{ delivered: boolean; reason?: string }> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${deps.carrierUrl.replace(/\/$/, "")}/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        to,
        channel: req.channel,
        body: req.body,
        messageId: req.messageId,
        locationId: req.locationId,
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    return { delivered: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) {
    return { delivered: false, reason: `carrier returned ${res.status}` };
  }
  const body = (await res.json()) as { status?: string; reason?: string };
  if (body.status === "delivered") {
    return { delivered: true };
  }
  return { delivered: false, reason: body.reason ?? `carrier status ${body.status ?? "unknown"}` };
}

/**
 * Runs one send end-to-end. `alreadyClaimed` is true when the caller
 * (HTTP route) already did the SET NX claim; the NATS consumer leaves it
 * false so the claim happens here and a redelivery is a no-op.
 */
export async function deliverMessage(
  deps: DispatcherDeps,
  req: SendRequest,
  opts: { alreadyClaimed?: boolean } = {},
): Promise<DeliverOutcome> {
  const traceId = req.traceId ?? `msg:${req.messageId}`;
  const logCtx = { locationId: req.locationId, traceId, messageId: req.messageId };
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  let to: string;
  try {
    to = await resolveTo(deps, req);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await deps.publish("message.failed", receipt(deps, req, "failed", "contact_lookup_failed"));
    await deps.publish("dlq.message", {
      ...envelope(deps, req),
      original: { ...req, error: reason },
    });
    log.error("send failed: contact could not be resolved", { ...logCtx, error: reason });
    incCounter("messages_failed_total", { locationId: req.locationId, channel: req.channel });
    return "failed";
  }

  const stopKey = `stop:${req.locationId}:${to}`;
  const stopped = await deps.redis.get(stopKey);
  if (stopped !== null) {
    await deps.publish(
      "message.failed",
      receipt(deps, req, "failed", "suppressed_stop"),
    );
    log.info("send suppressed: recipient on STOP list", { ...logCtx, to });
    return "suppressed";
  }

  if (!opts.alreadyClaimed) {
    const claimed = await storeIdempotency(
      req.locationId,
      req.idempotencyKey,
      req.messageId,
      deps.redis,
    );
    if (!claimed) {
      const existing = await checkIdempotency(req.locationId, req.idempotencyKey, deps.redis);
      log.info("duplicate send request, skipping", {
        ...logCtx,
        existingMessageId: existing ?? undefined,
      });
      return "duplicate";
    }
  }

  const semaphore = deps.semaphore ?? new PerLocationSemaphore(MAX_CONCURRENT_PER_LOCATION);
  const release = await semaphore.acquire(req.locationId);
  try {
    const maxAttempts = deps.maxAttempts ?? MAX_SEND_ATTEMPTS;
    let lastReason = "unknown";
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      incCounter("messages_sent_total", { locationId: req.locationId, channel: req.channel });
      const result = await callCarrier(deps, req, to);
      if (result.delivered) {
        await deps.publish("message.delivered", receipt(deps, req, "delivered"));
        await postBilling(deps, req);
        log.info("message delivered", { ...logCtx, channel: req.channel });
        incCounter("messages_delivered_total", { locationId: req.locationId, channel: req.channel });
        return "delivered";
      }
      lastReason = result.reason ?? "carrier failure";
      log.warn("carrier send failed", { ...logCtx, attempt, error: lastReason });
      if (attempt < maxAttempts) {
        await sleep(backoffMs(deps, attempt));
      }
    }
    await deps.publish("dlq.message", {
      ...envelope(deps, req),
      original: { ...req, to, error: lastReason },
    });
    await deps.publish("message.failed", receipt(deps, req, "failed", lastReason));
    log.error("send failed after retries, sent to DLQ", { ...logCtx, error: lastReason });
    incCounter("messages_failed_total", { locationId: req.locationId, channel: req.channel });
    return "failed";
  } finally {
    release();
  }
}
