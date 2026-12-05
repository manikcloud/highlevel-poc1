/**
 * lead.created consumer: NATS (at-least-once) -> Postgres upsert (exactly-once effect).
 * Redelivery is a no-op thanks to the crm.contact_leads mapping (see store.ts).
 * Unusable events (no location, no lead id, no email AND no phone) are acked
 * and published to dlq.lead.created instead of redelivering forever.
 */
import type { NatsMessage } from "@poc1/common";
import { createLogger } from "@poc1/common";
import type { Contact, PoolLike } from "./store.ts";
import { UnretryableLeadError, upsertContactForLead } from "./store.ts";
import type { UpsertOutcome } from "./store.ts";

export interface LeadEventInput {
  locationId: string;
  leadId: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  source: string | null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** traceId for logging only — must never throw, even on a null payload. */
function traceIdOf(msg: unknown): string | undefined {
  if (msg && typeof msg === "object") {
    const traceId = (msg as Record<string, unknown>).traceId;
    return typeof traceId === "string" ? traceId : undefined;
  }
  return undefined;
}

/**
 * Canonical shape (what lead-ingest publishes):
 *   { eventId, locationId, traceId, at, leadId, email, phone, name, source }
 * Tolerated fallbacks: contact fields nested under `contact` or `lead`,
 * lead id under `lead_id` / `id` / `contactId` / `lead.leadId` / `lead.lead_id`.
 * An empty string never shadows a valid fallback value. Email is lowercased
 * (Postgres UNIQUE(location_id, email) is case-sensitive; lead-ingest should
 * lowercase too). Anything else is rejected.
 */
export function normalizeLeadEvent(msg: NatsMessage): LeadEventInput | null {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return null;
  }
  const record = msg as unknown as Record<string, unknown>;
  const locationId = asNonEmptyString(record.locationId);
  const nestedRaw = record.contact ?? record.lead ?? {};
  const nested =
    nestedRaw !== null && typeof nestedRaw === "object" && !Array.isArray(nestedRaw)
      ? (nestedRaw as Record<string, unknown>)
      : {};
  const leadId =
    asNonEmptyString(record.leadId) ??
    asNonEmptyString(record.lead_id) ??
    asNonEmptyString(record.id) ??
    asNonEmptyString(record.contactId) ??
    asNonEmptyString(nested.leadId) ??
    asNonEmptyString(nested.lead_id);
  const emailRaw = asNonEmptyString(record.email) ?? asNonEmptyString(nested.email);
  const email = emailRaw ? emailRaw.toLowerCase() : null;
  const phone = asNonEmptyString(record.phone) ?? asNonEmptyString(nested.phone);
  const name = asNonEmptyString(record.name) ?? asNonEmptyString(nested.name);
  const source = asNonEmptyString(record.source) ?? asNonEmptyString(nested.source);
  if (!locationId || !leadId || (!email && !phone)) {
    return null;
  }
  return { locationId, leadId, email, phone, name, source };
}

export type HandleOutcome = UpsertOutcome | "dlq";

export interface ConsumerDeps {
  pool: PoolLike;
  /** Publishes the DLQ envelope to subject "dlq.lead.created". */
  publishDlq: (original: NatsMessage) => Promise<void>;
}

export function createLeadHandler(deps: ConsumerDeps) {
  const log = createLogger("contact-crm");

  return async function handleLeadCreated(msg: NatsMessage): Promise<HandleOutcome> {
    const input = normalizeLeadEvent(msg);
    if (!input) {
      log.warn("lead.created: unusable event, sending to DLQ", {
        traceId: traceIdOf(msg),
      });
      await deps.publishDlq(msg);
      return "dlq";
    }
    let result: { contact: Contact; outcome: UpsertOutcome };
    try {
      result = await upsertContactForLead(deps.pool, input);
    } catch (err) {
      if (err instanceof UnretryableLeadError) {
        // Identity conflict: retrying cannot fix it, so DLQ instead of
        // nacking forever (5 redeliveries then a silent drop).
        log.warn("lead.created: unretryable conflict, sending to DLQ", {
          locationId: input.locationId,
          traceId: traceIdOf(msg),
          leadId: input.leadId,
          error: err.message,
        });
        await deps.publishDlq(msg);
        return "dlq";
      }
      throw err;
    }
    const { contact, outcome } = result;
    log.info(`lead.created: contact ${outcome}`, {
      locationId: input.locationId,
      traceId: msg.traceId,
      leadId: input.leadId,
      contactId: contact.id,
    });
    return outcome;
  };
}
