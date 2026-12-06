/**
 * lead-ingest POST /v1/locations/:locationId/leads.
 * Order (CONTRACT.md): auth (401/403) -> Redis token bucket 100 req/10s
 * per location (101st -> 429) -> idempotency replay -> publish lead.created
 * (JetStream, via connectNats()) -> 201 {leadId, status: "received"}.
 * No Postgres in this service; no synchronous HTTP upsert — contact-crm
 * upserts the contact event-driven from lead.created.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ApiError,
  checkIdempotency,
  createLogger,
  currentTraceId,
  incCounter,
  requireLocation,
  storeIdempotency,
  tokenBucket,
} from "@poc1/common";
import type { NatsClient, RedisClientLike } from "@poc1/common";

const log = createLogger("lead-ingest");

export interface LeadRoutesDeps {
  redis: RedisClientLike;
  nats: NatsClient;
}

export interface LeadBody {
  email: string | null;
  phone: string | null;
  name: string | null;
  source: string | null;
}

/** lead_ + millisecond timestamp + short random suffix (same-ms uniqueness). */
export function createLeadId(): string {
  return `lead_${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
}

function asTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Validates the POST body. Matching contact-crm's normalize rule: at least
 * email or phone is required; an email, when present, must contain "@".
 * String fields are trimmed; email is lowercased. Throws ApiError(400).
 */
export function normalizeLeadBody(body: unknown): LeadBody {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "request body must be a JSON object");
  }
  const record = body as Record<string, unknown>;
  for (const field of ["email", "phone", "name", "source", "idempotencyKey"] as const) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new ApiError(400, `${field} must be a string`);
    }
  }
  const emailRaw = asTrimmedString(record.email);
  const email = emailRaw ? emailRaw.toLowerCase() : null;
  const phone = asTrimmedString(record.phone);
  const name = asTrimmedString(record.name);
  const source = asTrimmedString(record.source);
  if (email && !email.includes("@")) {
    throw new ApiError(400, "email must contain '@'");
  }
  if (!email && !phone) {
    throw new ApiError(400, "at least one of email or phone is required");
  }
  return { email, phone, name, source };
}

function idempotencyKeyOf(request: FastifyRequest, body: Record<string, unknown>): string | null {
  const header = request.headers["idempotency-key"];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  const raw = fromHeader ?? body.idempotencyKey;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

export function registerLeadRoutes(fastify: FastifyInstance, deps: LeadRoutesDeps): void {
  fastify.post("/v1/locations/:locationId/leads", async (request, reply) => {
    const { locationId } = request.params as { locationId: string };
    const traceId = currentTraceId() ?? randomUUID();

    await requireLocation(request, locationId);

    const bucket = await tokenBucket(locationId, 100, 10, deps.redis);
    if (!bucket.allowed) {
      log.warn("lead rate limited", { locationId, traceId });
      incCounter("leads_rate_limited_total", { locationId });
      throw new ApiError(429, "rate limit exceeded for this location");
    }

    const body = (request.body ?? {}) as Record<string, unknown>;
    const lead = normalizeLeadBody(body);
    const idemKey = idempotencyKeyOf(request, body);

    if (idemKey) {
      const cached = await checkIdempotency(locationId, idemKey, deps.redis);
      if (cached) {
        try {
          const replay = JSON.parse(cached) as { leadId: string; status: string };
          if (typeof replay.leadId === "string" && replay.status === "received") {
            log.info("lead replayed from idempotency key", {
              locationId,
              traceId,
              leadId: replay.leadId,
            });
            return reply.status(201).send(replay);
          }
        } catch {
          // Corrupt stored value: fall through and treat as a new request.
        }
      }
    }

    const leadId = createLeadId();
    const now = new Date().toISOString();
    await deps.nats.publish("lead.created", {
      eventId: randomUUID(),
      locationId,
      traceId,
      at: now,
      leadId,
      email: lead.email,
      phone: lead.phone,
      name: lead.name,
      source: lead.source,
    });
    const result = { leadId, status: "received" };
    if (idemKey) {
      // Stored after publish: a crash between publish and store replays the
      // same leadId, and contact-crm dedupes on it (contact_leads mapping).
      await storeIdempotency(locationId, idemKey, JSON.stringify(result), deps.redis);
    }
    log.info("lead received", { locationId, traceId, leadId });
    incCounter("leads_received_total", { locationId });
    return reply.status(201).send(result);
  });
}
