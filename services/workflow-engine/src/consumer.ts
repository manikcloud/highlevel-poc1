/**
 * Event handlers: lead.created / appointment.booked / appointment.completed.
 *
 * - lead.created: resolve the contact (cross-schema read of
 *   crm.contact_leads — the event carries a leadId, not a contactId),
 *   enrol the contact in the location's default ("new-lead") workflow.
 *   Enrolment is idempotent: an existing execution for
 *   (location, workflow, contact) makes a redelivery a no-op. If the
 *   contact row does not exist yet (contact-crm has not processed the
 *   lead), the handler polls for it every 5s for up to 120s (v5 fix: the
 *   old immediate throw burned all NATS redeliveries while contact-crm
 *   was down/slow, so Priya/Amit leads never got an execution). Only
 *   after that wait does it throw, so JetStream still redelivers.
 *   If the location has no "new-lead" workflow yet, it is created from
 *   the contract's default steps — the demo works without a prior POST.
 * - appointment.booked: move the contact's pipeline stage to Booked
 *   (direct cross-schema UPDATE; no pipeline endpoint exists in
 *   contact-crm).
 * - appointment.completed: send the review SMS via message.send.requested.
 *   The envelope carries `to` = the contact's phone from crm.contacts
 *   (resolveSendTo, same as the send steps — the review has no step, so
 *   there is no step-level `to` override). The address is resolved BEFORE
 *   the sent_actions row: no phone means throw so JetStream redelivers,
 *   never a send with no address (messaging-dispatcher would 401 on its
 *   contact-crm lookup and DLQ it), and no row is recorded, so the retry
 *   re-resolves instead of skipping.
 *   A sent_actions row is written BEFORE the publish, keyed
 *   `review:{locationId}:{contactId}:{appointmentId}`, so a redelivery
 *   cannot double-send the review.
 */
import { randomUUID } from "node:crypto";
import type { NatsMessage } from "@poc1/common";
import { createLogger } from "@poc1/common";
import type { PoolLike } from "./store.ts";
import {
  DuplicateSentActionError,
  createExecution,
  createWorkflow,
  findContactIdByLeadId,
  findExecutionForContact,
  findLatestExecutionForContact,
  findWorkflowByName,
  moveContactPipeline,
  recordSentAction,
} from "./store.ts";
import { REVIEW_SMS_BODY, defaultNewLeadSteps, DEFAULT_WORKFLOW_NAME } from "./steps.ts";
import { scheduleExecution } from "./scheduler.ts";
import { resolveSendTo } from "./scheduler.ts";
import type { SchedulerRedis } from "./scheduler.ts";

const log = createLogger("workflow-engine");

/**
 * Durables MUST be service-specific: contact-crm also consumes
 * lead.created, and sharing the subject-derived durable would make the two
 * services competing consumers (each event delivered to only one of them).
 */
export const DURABLES = {
  leadCreated: "poc1-workflow-engine-lead-created",
  appointmentBooked: "poc1-workflow-engine-appointment-booked",
  appointmentCompleted: "poc1-workflow-engine-appointment-completed",
} as const;

export interface NatsSubscriber {
  subscribe(
    subject: string,
    handler: (msg: NatsMessage) => Promise<void> | void,
    opts?: { durable?: string },
  ): Promise<void>;
}

/** The three subscriptions, with their explicit durables (index.ts calls this). */
export async function subscribeWorkflowHandlers(
  nats: NatsSubscriber,
  handlers: ReturnType<typeof createWorkflowHandlers>,
): Promise<void> {
  await nats.subscribe("lead.created", async (msg) => {
    await handlers.handleLeadCreated(msg);
  }, {
    durable: DURABLES.leadCreated,
  });
  await nats.subscribe(
    "appointment.booked",
    async (msg) => {
      await handlers.handleAppointmentBooked(msg);
    },
    { durable: DURABLES.appointmentBooked },
  );
  await nats.subscribe(
    "appointment.completed",
    async (msg) => {
      await handlers.handleAppointmentCompleted(msg);
    },
    { durable: DURABLES.appointmentCompleted },
  );
}

export interface WorkflowConsumerDeps {
  pool: PoolLike;
  redis: SchedulerRedis;
  publish: (subject: string, msg: NatsMessage) => Promise<void>;
  demoWaitSeconds: number;
  /** Clock seam (tests drive a fake clock; production uses wall time). */
  nowFn?: () => Date;
  /**
   * v5: how long handleLeadCreated waits for contact-crm to write the
   * contact row before throwing (JetStream redelivery). Defaults: poll
   * every 5000ms, give up after 120000ms. Tests pass small values.
   */
  contactPollIntervalMs?: number;
  contactWaitTimeoutMs?: number;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function locationOf(msg: NatsMessage): string | null {
  return asNonEmptyString(msg.locationId);
}

function contactIdOf(msg: NatsMessage): string | null {
  const record = msg as unknown as Record<string, unknown>;
  const nested = record.appointment;
  const nestedContact =
    nested !== null && typeof nested === "object" && !Array.isArray(nested)
      ? asNonEmptyString((nested as Record<string, unknown>).contactId) ??
        asNonEmptyString((nested as Record<string, unknown>).contact_id)
      : null;
  return (
    asNonEmptyString(record.contactId) ??
    asNonEmptyString(record.contact_id) ??
    nestedContact
  );
}

function appointmentIdOf(msg: NatsMessage): string | null {
  const record = msg as unknown as Record<string, unknown>;
  const nested = record.appointment;
  const nestedId =
    nested !== null && typeof nested === "object" && !Array.isArray(nested)
      ? asNonEmptyString((nested as Record<string, unknown>).id) ??
        asNonEmptyString((nested as Record<string, unknown>).appointmentId)
      : null;
  return asNonEmptyString(record.appointmentId) ?? asNonEmptyString(record.id) ?? nestedId;
}

function leadIdOf(msg: NatsMessage): string | null {
  const record = msg as unknown as Record<string, unknown>;
  return (
    asNonEmptyString(record.leadId) ??
    asNonEmptyString(record.lead_id) ??
    asNonEmptyString(record.id)
  );
}

export type EnrolOutcome = "enrolled" | "duplicate";

export function createWorkflowHandlers(deps: WorkflowConsumerDeps) {
  async function ensureDefaultWorkflow(locationId: string) {
    const existing = await findWorkflowByName(deps.pool, locationId, DEFAULT_WORKFLOW_NAME);
    if (existing) {
      return existing;
    }
    return createWorkflow(
      deps.pool,
      locationId,
      DEFAULT_WORKFLOW_NAME,
      defaultNewLeadSteps(deps.demoWaitSeconds),
    );
  }

  /**
   * v5: contact-crm may be slow or briefly down when lead.created arrives.
   * Poll for the contact row instead of throwing at once — the old code
   * burned all NATS redeliveries (maxDeliver 5) before contact-crm caught
   * up, so the lead never got a workflow execution. Only after the full
   * wait do we throw, so JetStream still redelivers (at-least-once).
   */
  async function waitForContactId(locationId: string, leadId: string): Promise<string | null> {
    const intervalMs = deps.contactPollIntervalMs ?? 5000;
    const timeoutMs = deps.contactWaitTimeoutMs ?? 120000;
    const started = Date.now();
    for (;;) {
      const found = await findContactIdByLeadId(deps.pool, locationId, leadId);
      if (found) {
        return found;
      }
      if (Date.now() - started >= timeoutMs) {
        return null;
      }
      log.info("lead.created: contact not found yet, waiting for contact-crm", {
        locationId,
        leadId,
        waitedMs: Date.now() - started,
      });
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  async function handleLeadCreated(msg: NatsMessage): Promise<EnrolOutcome> {
    const locationId = locationOf(msg);
    if (!locationId) {
      throw new Error("lead.created: missing locationId");
    }
    let contactId = contactIdOf(msg);
    if (!contactId) {
      const leadId = leadIdOf(msg);
      if (!leadId) {
        throw new Error("lead.created: missing leadId and contactId");
      }
      contactId = await waitForContactId(locationId, leadId);
    }
    if (!contactId) {
      // Waited the full timeout and contact-crm still has not processed
      // this lead; nack so JetStream redelivers after contact-crm catches up.
      throw new Error(`lead.created: contact not found yet for lead in location ${locationId}`);
    }
    const workflow = await ensureDefaultWorkflow(locationId);
    const existing = await findExecutionForContact(deps.pool, locationId, workflow.id, contactId);
    if (existing) {
      log.info("lead.created: duplicate delivery, already enrolled", {
        locationId,
        traceId: msg.traceId,
        contactId,
        executionId: existing.id,
      });
      return "duplicate";
    }
    const now = (deps.nowFn ?? (() => new Date()))();
    // Save the lead's ORIGINAL traceId on the execution record so the
    // scheduler threads it through workflow -> dispatcher -> carrier
    // instead of minting a fresh one per execution.
    const traceId = typeof msg.traceId === "string" && msg.traceId ? msg.traceId : undefined;
    const execution = await createExecution(
      deps.pool,
      locationId,
      workflow.id,
      contactId,
      now,
      traceId,
    );
    await scheduleExecution(deps.redis, execution.id, now, traceId);
    log.info("lead.created: enrolled contact in new-lead workflow", {
      locationId,
      traceId: msg.traceId,
      contactId,
      executionId: execution.id,
    });
    return "enrolled";
  }

  async function handleAppointmentBooked(msg: NatsMessage): Promise<void> {
    const locationId = locationOf(msg);
    const contactId = contactIdOf(msg);
    if (!locationId || !contactId) {
      throw new Error("appointment.booked: missing locationId or contactId");
    }
    const moved = await moveContactPipeline(deps.pool, locationId, contactId, "Booked");
    if (!moved) {
      throw new Error(`appointment.booked: contact ${contactId} not found`);
    }
    log.info("appointment.booked: pipeline moved to Booked", {
      locationId,
      traceId: msg.traceId,
      contactId,
    });
  }

  async function handleAppointmentCompleted(msg: NatsMessage): Promise<void> {
    const locationId = locationOf(msg);
    const contactId = contactIdOf(msg);
    if (!locationId || !contactId) {
      throw new Error("appointment.completed: missing locationId or contactId");
    }
    const appointmentId = appointmentIdOf(msg) ?? "unknown";
    const idempotencyKey = `review:${locationId}:${contactId}:${appointmentId}`;
    // Resolve the recipient BEFORE the sent_actions row (same ordering as
    // the send steps in scheduler.ts — see the file header): no phone
    // throws, JetStream redelivers, and no row is recorded.
    const to = await resolveSendTo(deps.pool, locationId, contactId, "sms");
    const latest = await findLatestExecutionForContact(deps.pool, locationId, contactId);
    try {
      await recordSentAction(
        deps.pool,
        locationId,
        latest ? latest.id : null,
        idempotencyKey,
        "sms",
      );
    } catch (err) {
      if (err instanceof DuplicateSentActionError) {
        log.info("appointment.completed: review SMS already recorded, skipping", {
          locationId,
          traceId: msg.traceId,
          contactId,
        });
        return;
      }
      throw err;
    }
    await deps.publish("message.send.requested", {
      eventId: randomUUID(),
      locationId,
      traceId: typeof msg.traceId === "string" ? msg.traceId : `workflow:${contactId}`,
      at: new Date().toISOString(),
      messageId: randomUUID(),
      contactId,
      channel: "sms",
      to,
      body: REVIEW_SMS_BODY,
      idempotencyKey,
    });
    log.info("appointment.completed: review SMS requested", {
      locationId,
      traceId: msg.traceId,
      contactId,
    });
  }

  return { handleLeadCreated, handleAppointmentBooked, handleAppointmentCompleted };
}
