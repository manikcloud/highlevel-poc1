/**
 * Scheduler + step executor.
 *
 * Due executions live in a Redis sorted set (`workflow:due`, score =
 * next_run_at epoch ms, member = execution id). A 1s tick claims due
 * members (ZRANGEBYSCORE then ZREM — claim before execute, so a crash
 * between claim and execute is recovered by the sent_actions dedupe and
 * by NATS redelivery of the enrolment event, not by double execution).
 *
 * Retry policy: 1 initial attempt + 3 retries (MAX_ATTEMPTS = 4) with
 * exponential backoff (2^attempt seconds). After the last failure the
 * step is published to dlq.workflow.step and the execution is failed.
 *
 * Send ordering (the done-test anchor): the sent_actions row
 * (idempotency_key UNIQUE) is written BEFORE the message.send.requested
 * publish, so a kill between record and publish can never double-send —
 * the retry sees the row (DuplicateSentActionError) and skips the publish.
 *
 * Recipient address (`to` in the envelope): a send step's own `to` wins;
 * otherwise the enrolled contact's phone (sms) / email (email) is read
 * from crm.contacts (findContactAddress — cross-schema, no HTTP call:
 * messaging-dispatcher's contact-crm lookup 401s, there is no
 * service-to-service credential). The address is resolved BEFORE the
 * sent_actions row: a step with no address anywhere must fail (retry
 * then DLQ), never record a send that never happened — a recorded row
 * would make the retry skip the publish and mark the step succeeded.
 */
import { randomUUID } from "node:crypto";
import { createLogger, incCounter } from "@poc1/common";
import type { NatsMessage, RedisClientLike } from "@poc1/common";
import type { Execution, PoolLike, WorkflowStep } from "./store.ts";
import {
  DuplicateSentActionError,
  findContactAddress,
  getExecution,
  getOrCreateStepRow,
  getStepRow,
  getWorkflow,
  recordSentAction,
  moveContactPipeline,
  updateExecution,
  updateStepRow,
} from "./store.ts";

const log = createLogger("workflow-engine");

export const DUE_SET_KEY = "workflow:due";

/**
 * The lead's original traceId, keyed by execution id. workflow.executions
 * has no trace_id column, so the traceId rides in Redis next to the due
 * set: scheduleExecution writes it, tick reads it back onto the execution
 * before running it. The key is never deleted on claim — a retry or a
 * DLQ replay re-schedules the same execution and must keep the same
 * original traceId.
 */
export const TRACE_KEY_PREFIX = "workflow:trace:";

export function traceKey(executionId: string): string {
  return `${TRACE_KEY_PREFIX}${executionId}`;
}

/** Retries: 1 initial attempt + 3 retries, then DLQ. */
export const MAX_ATTEMPTS = 4;

export interface SchedulerRedis extends RedisClientLike {
  zrangebyscore(key: string, min: number, max: number): Promise<string[]>;
  zrem(key: string, member: string): Promise<number>;
}

export interface ExecutorDeps {
  pool: PoolLike;
  redis: SchedulerRedis;
  publish: (subject: string, msg: NatsMessage) => Promise<void>;
  publishDlq: (msg: NatsMessage) => Promise<void>;
  fetchImpl?: typeof fetch;
  nowFn?: () => Date;
  /** Backoff before retry `attempt` (1-based). Default: 2^attempt seconds. */
  backoffMs?: (attempt: number) => number;
}

export async function scheduleExecution(
  redis: SchedulerRedis,
  executionId: string,
  runAt: Date,
  traceId?: string,
): Promise<void> {
  await redis.zadd(DUE_SET_KEY, runAt.getTime(), executionId);
  if (traceId) {
    await redis.set(traceKey(executionId), traceId);
  }
}

/** Claim every execution due at `now` (removes them from the set). */
export async function claimDue(redis: SchedulerRedis, now: Date): Promise<string[]> {
  const due = await redis.zrangebyscore(DUE_SET_KEY, 0, now.getTime());
  for (const id of due) {
    await redis.zrem(DUE_SET_KEY, id);
  }
  return due;
}

function envelope(locationId: string, traceId: string): NatsMessage {
  return {
    eventId: randomUUID(),
    locationId,
    traceId,
    at: new Date().toISOString(),
  };
}

function backoffDefaultMs(attempt: number): number {
  return Math.pow(2, attempt) * 1000;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Recipient for a send: an explicit `to` if set, else the enrolled
 * contact's phone (sms) / email (email) from crm.contacts. Throws when
 * neither supplies an address — the caller lets that throw through the
 * existing retry/DLQ path, and no sent_actions row is recorded, so the
 * retry re-resolves the address instead of skipping. Send steps pass
 * their own `to`; the review SMS (consumer.ts) has no step, so it passes
 * none and always uses the contact phone.
 */
export async function resolveSendTo(
  pool: PoolLike,
  locationId: string,
  contactId: string,
  channel: "sms" | "email",
  explicitTo?: string | null,
): Promise<string> {
  const explicit = asNonEmptyString(explicitTo);
  if (explicit) {
    return explicit;
  }
  const contact = await findContactAddress(pool, locationId, contactId);
  const field = channel === "sms" ? "phone" : "email";
  const address = asNonEmptyString(contact?.[field]);
  if (!address) {
    throw new Error(
      `no ${field} address for contact ${contactId} ` +
        `(no explicit 'to' and crm.contacts has none)`,
    );
  }
  return address;
}

async function runStep(
  deps: ExecutorDeps,
  execution: Execution,
  step: WorkflowStep,
  now: Date,
): Promise<{ nextRunAt: Date }> {
  // The lead's ORIGINAL traceId (threaded from lead.created via the
  // execution record + Redis — never a fresh id minted here).
  const traceId = execution.traceId ?? "unknown";
  switch (step.kind) {
    case "wait": {
      return { nextRunAt: new Date(now.getTime() + (step.seconds ?? 0) * 1000) };
    }
    case "send_sms":
    case "send_email": {
      const channel = step.kind === "send_sms" ? "sms" : "email";
      const idempotencyKey = `${execution.id}:${execution.currentStep}`;
      const messageId = randomUUID();
      // Resolve the recipient BEFORE the sent_actions row (see file header).
      const to = await resolveSendTo(deps.pool, execution.locationId, execution.contactId, channel, step.to);
      // sent_actions FIRST — before any publish (see file header).
      try {
        await recordSentAction(deps.pool, execution.locationId, execution.id, idempotencyKey, channel);
      } catch (err) {
        if (err instanceof DuplicateSentActionError) {
          log.warn("send step already recorded, skipping republish", {
            locationId: execution.locationId,
            traceId,
            executionId: execution.id,
            stepIndex: execution.currentStep,
          });
          return { nextRunAt: now };
        }
        throw err;
      }
      await deps.publish("message.send.requested", {
        ...envelope(execution.locationId, traceId),
        messageId,
        contactId: execution.contactId,
        channel,
        to,
        body: step.body ?? "",
        idempotencyKey,
      });
      return { nextRunAt: now };
    }
    case "move_pipeline": {
      const moved = await moveContactPipeline(
        deps.pool,
        execution.locationId,
        execution.contactId,
        step.stage ?? "Booked",
      );
      if (!moved) {
        throw new Error(`move_pipeline: contact ${execution.contactId} not found`);
      }
      return { nextRunAt: now };
    }
    case "webhook": {
      const fetchImpl = deps.fetchImpl ?? fetch;
      const res = await fetchImpl(step.url ?? "", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          executionId: execution.id,
          locationId: execution.locationId,
          contactId: execution.contactId,
          stepIndex: execution.currentStep,
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        throw new Error(`webhook ${step.url} returned ${res.status}`);
      }
      return { nextRunAt: now };
    }
    default:
      throw new Error(`unsupported step kind ${(step as WorkflowStep).kind}`);
  }
}

/** Executes the current step of one execution (called for due executions). */
export async function executeExecution(deps: ExecutorDeps, execution: Execution): Promise<void> {
  const now = (deps.nowFn ?? (() => new Date()))();
  // The lead's ORIGINAL traceId (threaded from lead.created via the
  // execution record + Redis — never a fresh id minted here).
  const traceId = execution.traceId ?? "unknown";
  if (execution.status === "completed" || execution.status === "failed") {
    return;
  }
  const workflow = await getWorkflow(deps.pool, execution.locationId, execution.workflowId);
  if (!workflow) {
    log.error("execution references a missing workflow, failing it", {
      locationId: execution.locationId,
      traceId,
      executionId: execution.id,
    });
    execution.status = "failed";
    execution.nextRunAt = null;
    await updateExecution(deps.pool, execution);
    incCounter("workflow_executions_failed_total", { locationId: execution.locationId });
    return;
  }
  const step = workflow.steps[execution.currentStep];
  if (!step) {
    execution.status = "completed";
    execution.nextRunAt = null;
    await updateExecution(deps.pool, execution);
    incCounter("workflow_executions_completed_total", { locationId: execution.locationId });
    return;
  }
  const stepRow = await getOrCreateStepRow(deps.pool, execution.id, execution.currentStep);
  try {
    const { nextRunAt } = await runStep(deps, execution, step, now);
    await updateStepRow(deps.pool, execution.id, execution.currentStep, "succeeded", stepRow.attempts, null);
    const isLast = execution.currentStep >= workflow.steps.length - 1;
    if (isLast) {
      execution.status = "completed";
      execution.nextRunAt = null;
      incCounter("workflow_executions_completed_total", { locationId: execution.locationId });
    } else {
      execution.currentStep += 1;
      execution.nextRunAt = nextRunAt.toISOString();
      await scheduleExecution(deps.redis, execution.id, nextRunAt, execution.traceId);
    }
    await updateExecution(deps.pool, execution);
    log.info(`step ${execution.currentStep} ${isLast ? "completed workflow" : "done"}`, {
      locationId: execution.locationId,
      traceId,
      executionId: execution.id,
    });
  } catch (err) {
    const attempts = stepRow.attempts + 1;
    const message = err instanceof Error ? err.message : String(err);
    const maxAttempts = MAX_ATTEMPTS;
    if (attempts >= maxAttempts) {
      await updateStepRow(deps.pool, execution.id, execution.currentStep, "failed", attempts, message);
      execution.status = "failed";
      execution.nextRunAt = null;
      await updateExecution(deps.pool, execution);
      incCounter("workflow_executions_failed_total", { locationId: execution.locationId });
      await deps.publishDlq({
        ...envelope(execution.locationId, traceId),
        original: {
          executionId: execution.id,
          locationId: execution.locationId,
          contactId: execution.contactId,
          stepIndex: execution.currentStep,
          step,
          error: message,
          attempts,
        },
      });
      log.error("step failed after retries, sent to DLQ", {
        locationId: execution.locationId,
        traceId,
        executionId: execution.id,
        stepIndex: execution.currentStep,
        error: message,
      });
    } else {
      const backoff = (deps.backoffMs ?? backoffDefaultMs)(attempts);
      const retryAt = new Date(now.getTime() + backoff);
      await updateStepRow(deps.pool, execution.id, execution.currentStep, "failed", attempts, message);
      execution.nextRunAt = retryAt.toISOString();
      await updateExecution(deps.pool, execution);
      await scheduleExecution(deps.redis, execution.id, retryAt, execution.traceId);
      log.warn("step failed, scheduled retry", {
        locationId: execution.locationId,
        traceId,
        executionId: execution.id,
        stepIndex: execution.currentStep,
        attempts,
        error: message,
      });
    }
  }
}

/** One scheduler tick: claim due executions and run each (failures isolated per execution). */
export async function tick(deps: ExecutorDeps): Promise<void> {
  const now = (deps.nowFn ?? (() => new Date()))();
  const due = await claimDue(deps.redis, now);
  for (const id of due) {
    try {
      const execution = await getExecution(deps.pool, id);
      if (!execution) {
        continue;
      }
      // Recover the lead's original traceId (written by scheduleExecution);
      // the executions table itself has no trace_id column.
      const storedTraceId = await deps.redis.get(traceKey(id));
      if (storedTraceId) {
        execution.traceId = storedTraceId;
      }
      await executeExecution(deps, execution);
    } catch (err) {
      log.error("scheduler tick failed for execution", {
        executionId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export { getStepRow };
