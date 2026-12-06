/**
 * workflow-engine store: Postgres access for workflow.workflows,
 * workflow.executions, workflow.execution_steps and workflow.sent_actions
 * (migration 003_workflow.sql — no schema is invented here).
 *
 * Every query filters on location_id, except:
 * - getExecution(id) — used by POST /v1/dlq/:id/replay, whose path carries
 *   no locationId (operator route; see routes.ts).
 * - moveContactPipeline / findContactIdByLeadId / findContactAddress —
 *   CROSS-SCHEMA access to crm.contacts / crm.contact_leads in the same
 *   Postgres database. There is no pipeline-move endpoint in contact-crm
 *   (CONTRACT.md), so the move is a qualified UPDATE here. It is still
 *   location-scoped (id + location_id), so a workflow can never move
 *   another tenant's contact. The lead->contact lookup is the same
 *   cross-schema read: lead.created carries a leadId, not a contactId,
 *   and there is no service-to-service credential for a contact-crm HTTP
 *   lookup. The address read is the same again: messaging-dispatcher's
 *   contact lookup 401s for the same reason, so send steps resolve `to`
 *   from crm.contacts here and carry it in the envelope instead.
 */

export interface PoolClientLike {
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: any[]; rowCount: number | null }>;
  release(): void;
}

export interface PoolLike {
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: any[]; rowCount: number | null }>;
  connect(): Promise<PoolClientLike>;
}

export type StepKind = "wait" | "send_sms" | "send_email" | "move_pipeline" | "webhook";

export interface WorkflowStep {
  kind: StepKind;
  seconds?: number;
  to?: string;
  body?: string;
  stage?: string;
  url?: string;
}

export interface Workflow {
  id: string;
  locationId: string;
  name: string;
  steps: WorkflowStep[];
  createdAt: string;
}

export interface Execution {
  id: string;
  locationId: string;
  workflowId: string;
  contactId: string;
  status: string;
  currentStep: number;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * TraceId of the lead.created event that enrolled this execution.
   * NOT a DB column (migration 003 has none): carried in memory from
   * createExecution, and persisted in Redis by scheduleExecution so the
   * scheduler tick can recover it after re-loading the row.
   */
  traceId?: string;
}

export interface ExecutionStepRow {
  id: string;
  executionId: string;
  stepIndex: number;
  status: string;
  attempts: number;
  lastError: string | null;
}

const WORKFLOW_COLUMNS = "id, location_id, name, steps, created_at";
const EXECUTION_COLUMNS =
  "id, location_id, workflow_id, contact_id, status, current_step, next_run_at, created_at, updated_at";
const STEP_COLUMNS = "id, execution_id, step_index, status, attempts, last_error";

function rowToWorkflow(row: any): Workflow {
  return {
    id: row.id,
    locationId: row.location_id,
    name: row.name,
    steps: typeof row.steps === "string" ? JSON.parse(row.steps) : row.steps,
    createdAt: row.created_at,
  };
}

function rowToExecution(row: any): Execution {
  return {
    id: row.id,
    locationId: row.location_id,
    workflowId: row.workflow_id,
    contactId: row.contact_id,
    status: row.status,
    currentStep: row.current_step,
    nextRunAt: row.next_run_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToStep(row: any): ExecutionStepRow {
  return {
    id: row.id,
    executionId: row.execution_id,
    stepIndex: row.step_index,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error ?? null,
  };
}

export async function createWorkflow(
  pool: PoolLike,
  locationId: string,
  name: string,
  steps: WorkflowStep[],
): Promise<Workflow> {
  const res = await pool.query(
    `INSERT INTO workflow.workflows (id, location_id, name, steps)
       VALUES (gen_random_uuid(), $1, $2, $3)
       RETURNING ${WORKFLOW_COLUMNS}`,
    [locationId, name, JSON.stringify(steps)],
  );
  return rowToWorkflow(res.rows[0]);
}

export async function getWorkflow(
  pool: PoolLike,
  locationId: string,
  id: string,
): Promise<Workflow | null> {
  const res = await pool.query(
    `SELECT ${WORKFLOW_COLUMNS} FROM workflow.workflows WHERE id = $1 AND location_id = $2`,
    [id, locationId],
  );
  return res.rows.length > 0 ? rowToWorkflow(res.rows[0]) : null;
}

export async function findWorkflowByName(
  pool: PoolLike,
  locationId: string,
  name: string,
): Promise<Workflow | null> {
  const res = await pool.query(
    `SELECT ${WORKFLOW_COLUMNS} FROM workflow.workflows WHERE location_id = $1 AND name = $2`,
    [locationId, name],
  );
  return res.rows.length > 0 ? rowToWorkflow(res.rows[0]) : null;
}

export async function createExecution(
  pool: PoolLike,
  locationId: string,
  workflowId: string,
  contactId: string,
  nextRunAt: Date,
  traceId?: string,
): Promise<Execution> {
  const res = await pool.query(
    `INSERT INTO workflow.executions (id, location_id, workflow_id, contact_id, status, current_step, next_run_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 'running', 0, $4)
       RETURNING ${EXECUTION_COLUMNS}`,
    [locationId, workflowId, contactId, nextRunAt.toISOString()],
  );
  const execution = rowToExecution(res.rows[0]);
  // In-memory only (no trace_id column): the caller persists it in Redis
  // via scheduleExecution so later ticks can recover it.
  if (traceId) {
    execution.traceId = traceId;
  }
  return execution;
}

/** Dedupe anchor for at-least-once enrolment: one execution per (location, workflow, contact). */
export async function findExecutionForContact(
  pool: PoolLike,
  locationId: string,
  workflowId: string,
  contactId: string,
): Promise<Execution | null> {
  const res = await pool.query(
    `SELECT ${EXECUTION_COLUMNS} FROM workflow.executions
       WHERE location_id = $1 AND workflow_id = $2 AND contact_id = $3`,
    [locationId, workflowId, contactId],
  );
  return res.rows.length > 0 ? rowToExecution(res.rows[0]) : null;
}

export async function findLatestExecutionForContact(
  pool: PoolLike,
  locationId: string,
  contactId: string,
): Promise<Execution | null> {
  const res = await pool.query(
    `SELECT ${EXECUTION_COLUMNS} FROM workflow.executions
       WHERE location_id = $1 AND contact_id = $2 ORDER BY created_at DESC LIMIT 1`,
    [locationId, contactId],
  );
  return res.rows.length > 0 ? rowToExecution(res.rows[0]) : null;
}

export async function getExecution(pool: PoolLike, id: string): Promise<Execution | null> {
  const res = await pool.query(
    `SELECT ${EXECUTION_COLUMNS} FROM workflow.executions WHERE id = $1`,
    [id],
  );
  return res.rows.length > 0 ? rowToExecution(res.rows[0]) : null;
}

export async function listExecutions(pool: PoolLike, locationId: string): Promise<Execution[]> {
  const res = await pool.query(
    `SELECT ${EXECUTION_COLUMNS} FROM workflow.executions
       WHERE location_id = $1 ORDER BY created_at DESC`,
    [locationId],
  );
  return res.rows.map(rowToExecution);
}

export async function updateExecution(
  pool: PoolLike,
  execution: Execution,
): Promise<Execution> {
  const res = await pool.query(
    `UPDATE workflow.executions
        SET status = $1, current_step = $2, next_run_at = $3, updated_at = now()
      WHERE id = $4 AND location_id = $5
      RETURNING ${EXECUTION_COLUMNS}`,
    [
      execution.status,
      execution.currentStep,
      execution.nextRunAt,
      execution.id,
      execution.locationId,
    ],
  );
  return rowToExecution(res.rows[0]);
}

export async function getStepRow(
  pool: PoolLike,
  executionId: string,
  stepIndex: number,
): Promise<ExecutionStepRow | null> {
  const res = await pool.query(
    `SELECT ${STEP_COLUMNS} FROM workflow.execution_steps
       WHERE execution_id = $1 AND step_index = $2`,
    [executionId, stepIndex],
  );
  return res.rows.length > 0 ? rowToStep(res.rows[0]) : null;
}

export async function getOrCreateStepRow(
  pool: PoolLike,
  executionId: string,
  stepIndex: number,
): Promise<ExecutionStepRow> {
  const existing = await getStepRow(pool, executionId, stepIndex);
  if (existing) {
    return existing;
  }
  const res = await pool.query(
    `INSERT INTO workflow.execution_steps (id, execution_id, step_index, status, attempts)
       VALUES (gen_random_uuid(), $1, $2, 'pending', 0)
       RETURNING ${STEP_COLUMNS}`,
    [executionId, stepIndex],
  );
  return rowToStep(res.rows[0]);
}

export async function updateStepRow(
  pool: PoolLike,
  executionId: string,
  stepIndex: number,
  status: string,
  attempts: number,
  lastError: string | null,
): Promise<void> {
  await pool.query(
    `UPDATE workflow.execution_steps
        SET status = $1, attempts = $2, last_error = $3, updated_at = now()
      WHERE execution_id = $4 AND step_index = $5`,
    [status, attempts, lastError, executionId, stepIndex],
  );
}

/** Finds the execution that owns an execution_steps row (DLQ replay by step id). */
export async function getExecutionForStepRow(
  pool: PoolLike,
  stepId: string,
): Promise<Execution | null> {
  const res = await pool.query(
    `SELECT ${EXECUTION_COLUMNS} FROM workflow.executions
       WHERE id = (SELECT execution_id FROM workflow.execution_steps WHERE id = $1)`,
    [stepId],
  );
  return res.rows.length > 0 ? rowToExecution(res.rows[0]) : null;
}

/**
 * Raised when the sent_actions UNIQUE(idempotency_key) fires: the action was
 * already recorded, i.e. a previous attempt got past this point. The caller
 * must NOT publish again — the row existing means the send may already have
 * happened (crash between record and publish is the case this prevents).
 */
export class DuplicateSentActionError extends Error {
  constructor(idempotencyKey: string) {
    super(`sent_actions already has idempotency_key ${idempotencyKey}`);
    this.name = "DuplicateSentActionError";
  }
}

/**
 * Write the sent_actions row BEFORE any send/publish. The UNIQUE
 * idempotency_key is what makes a kill mid-wait / mid-send safe: a retry
 * sees the row and skips the publish instead of double-sending.
 */
export async function recordSentAction(
  pool: PoolLike,
  locationId: string,
  executionId: string | null,
  idempotencyKey: string,
  channel: string,
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO workflow.sent_actions (id, location_id, execution_id, idempotency_key, channel, status)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'sent')`,
      [locationId, executionId, idempotencyKey, channel],
    );
  } catch (err: any) {
    if (err?.code === "23505") {
      throw new DuplicateSentActionError(idempotencyKey);
    }
    throw err;
  }
}

/** Cross-schema write (see file header): no pipeline-move endpoint exists in contact-crm. */
export async function moveContactPipeline(
  pool: PoolLike,
  locationId: string,
  contactId: string,
  stage: string,
): Promise<boolean> {
  const res = await pool.query(
    `UPDATE crm.contacts SET pipeline_stage = $1, updated_at = now()
      WHERE id = $2 AND location_id = $3`,
    [stage, contactId, locationId],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Cross-schema read (see file header): lead.created carries a leadId, not a contactId. */
export async function findContactIdByLeadId(
  pool: PoolLike,
  locationId: string,
  leadId: string,
): Promise<string | null> {
  const res = await pool.query(
    "SELECT contact_id FROM crm.contact_leads WHERE location_id = $1 AND lead_id = $2",
    [locationId, leadId],
  );
  return res.rows.length > 0 ? (res.rows[0].contact_id as string) : null;
}

export interface ContactAddress {
  email: string | null;
  phone: string | null;
}

/**
 * Cross-schema read (see file header): the enrolled contact's phone/email,
 * so a send step can carry `to` in the message.send.requested envelope
 * instead of relying on messaging-dispatcher's contact-crm HTTP lookup
 * (which 401s — the contract defines no service-to-service credential).
 * Location-scoped, so a workflow can never read another tenant's contact.
 */
export async function findContactAddress(
  pool: PoolLike,
  locationId: string,
  contactId: string,
): Promise<ContactAddress | null> {
  const res = await pool.query(
    "SELECT email, phone FROM crm.contacts WHERE id = $1 AND location_id = $2",
    [contactId, locationId],
  );
  if (res.rows.length === 0) {
    return null;
  }
  const row = res.rows[0];
  return {
    email: typeof row.email === "string" ? row.email : null,
    phone: typeof row.phone === "string" ? row.phone : null,
  };
}
