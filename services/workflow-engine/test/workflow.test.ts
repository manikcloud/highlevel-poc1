/**
 * workflow-engine unit tests (in-VM, no Docker/Postgres/Redis/NATS).
 * FakePool mirrors the real SQL semantics (UNIQUE sent_actions key,
 * execution/step rows, cross-schema contact reads/writes) so the dedupe
 * and ordering logic is tested, not mocked away. FakeRedis implements
 * the sorted set the scheduler claims from; FakeNats records publishes
 * and the durable opts passed to subscribe.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { errorHandler } from "@poc1/common";
import type { NatsMessage } from "@poc1/common";
import type { PoolClientLike, PoolLike } from "../src/store.ts";
import {
  createWorkflow,
  createExecution,
  findExecutionForContact,
} from "../src/store.ts";
import { createWorkflowHandlers, subscribeWorkflowHandlers, DURABLES } from "../src/consumer.ts";
import { registerWorkflowRoutes } from "../src/routes.ts";
import { tick, DUE_SET_KEY } from "../src/scheduler.ts";
import type { ExecutorDeps, SchedulerRedis } from "../src/scheduler.ts";

type Row = Record<string, any>;

class FakePool implements PoolLike {
  workflows = new Map<string, Row>();
  executions = new Map<string, Row>();
  steps = new Map<string, Row>();
  sentActions = new Map<string, Row>();
  contacts = new Map<string, Row>();
  contactLeads = new Map<string, string>();
  seq = 0;
  ops: string[];

  constructor(ops: string[]) {
    this.ops = ops;
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  private now(): string {
    return new Date().toISOString();
  }

  seedContact(locationId: string, contactId: string, leadId?: string, overrides: Partial<Row> = {}): void {
    this.contacts.set(contactId, {
      id: contactId,
      location_id: locationId,
      email: "a@example.com",
      phone: "+15550001111",
      pipeline_stage: "New",
      ...overrides,
    });
    if (leadId) {
      this.contactLeads.set(`${locationId}|${leadId}`, contactId);
    }
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number | null }> {
    if (text.includes("SELECT 1")) {
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO workflow.sent_actions")) {
      this.ops.push("sent_actions:insert");
      const [locationId, executionId, key, channel] = params as [string, string | null, string, string];
      if (this.sentActions.has(key)) {
        const err: any = new Error("duplicate key value violates unique constraint");
        err.code = "23505";
        throw err;
      }
      const row = {
        id: this.nextId("sa"),
        location_id: locationId,
        execution_id: executionId,
        idempotency_key: key,
        channel,
        status: "sent",
        created_at: this.now(),
      };
      this.sentActions.set(key, row);
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("INSERT INTO workflow.workflows")) {
      const [locationId, name, steps] = params as [string, string, string];
      const row = {
        id: this.nextId("wf"),
        location_id: locationId,
        name,
        steps,
        created_at: this.now(),
      };
      this.workflows.set(row.id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO workflow.executions")) {
      const [locationId, workflowId, contactId, nextRunAt] = params as [string, string, string, string];
      const row = {
        id: this.nextId("exec"),
        location_id: locationId,
        workflow_id: workflowId,
        contact_id: contactId,
        status: "running",
        current_step: 0,
        next_run_at: nextRunAt,
        created_at: this.now(),
        updated_at: this.now(),
        seq: this.seq,
      };
      this.executions.set(row.id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO workflow.execution_steps")) {
      const [executionId, stepIndex] = params as [string, number];
      const row = {
        id: this.nextId("step"),
        execution_id: executionId,
        step_index: stepIndex,
        status: "pending",
        attempts: 0,
        last_error: null,
      };
      this.steps.set(`${executionId}|${stepIndex}`, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    // Step-row -> execution lookup (DLQ replay by step id). Must precede
    // the generic executions-by-id branch (both mention the table).
    if (text.includes("FROM workflow.executions") && text.includes("FROM workflow.execution_steps")) {
      const [stepId] = params as [string];
      const step = [...this.steps.values()].find((s) => s.id === stepId);
      const row = step ? this.executions.get(step.execution_id) : undefined;
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("FROM workflow.workflows WHERE id")) {
      const [id] = params as [string];
      const row = this.workflows.get(id);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("FROM workflow.workflows WHERE location_id")) {
      const [locationId, name] = params as [string, string];
      const row = [...this.workflows.values()].find(
        (w) => w.location_id === locationId && w.name === name,
      );
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("FROM workflow.executions") && text.includes("AND workflow_id")) {
      const [locationId, workflowId, contactId] = params as [string, string, string];
      const row = [...this.executions.values()].find(
        (e) =>
          e.location_id === locationId && e.workflow_id === workflowId && e.contact_id === contactId,
      );
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("FROM workflow.executions") && text.includes("LIMIT 1")) {
      const [locationId, contactId] = params as [string, string];
      const rows = [...this.executions.values()]
        .filter((e) => e.location_id === locationId && e.contact_id === contactId)
        .sort((a, b) => b.seq - a.seq);
      return { rows: rows.length > 0 ? [{ ...rows[0] }] : [], rowCount: rows.length > 0 ? 1 : 0 };
    }
    if (text.includes("FROM workflow.executions WHERE id")) {
      const [id] = params as [string];
      const row = this.executions.get(id);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("FROM workflow.executions") && text.includes("ORDER BY created_at DESC")) {
      const [locationId] = params as [string];
      const rows = [...this.executions.values()]
        .filter((e) => e.location_id === locationId)
        .sort((a, b) => b.seq - a.seq);
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }
    if (text.includes("UPDATE workflow.executions")) {
      const [status, currentStep, nextRunAt, id] = params as [string, number, string | null, string];
      const row = this.executions.get(id);
      if (!row) {
        return { rows: [], rowCount: 0 };
      }
      row.status = status;
      row.current_step = currentStep;
      row.next_run_at = nextRunAt;
      row.updated_at = this.now();
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.includes("FROM workflow.execution_steps")) {
      const [executionId, stepIndex] = params as [string, number];
      const row = this.steps.get(`${executionId}|${stepIndex}`);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("UPDATE workflow.execution_steps")) {
      const [status, attempts, lastError, executionId, stepIndex] = params as [
        string,
        number,
        string | null,
        string,
        number,
      ];
      const row = this.steps.get(`${executionId}|${stepIndex}`);
      if (row) {
        row.status = status;
        row.attempts = attempts;
        row.last_error = lastError;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("UPDATE crm.contacts")) {
      const [stage, id, locationId] = params as [string, string, string];
      const row = this.contacts.get(id);
      if (!row || row.location_id !== locationId) {
        return { rows: [], rowCount: 0 };
      }
      row.pipeline_stage = stage;
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("FROM crm.contact_leads")) {
      const [locationId, leadId] = params as [string, string];
      const contactId = this.contactLeads.get(`${locationId}|${leadId}`);
      return {
        rows: contactId ? [{ contact_id: contactId }] : [],
        rowCount: contactId ? 1 : 0,
      };
    }
    if (text.includes("FROM crm.contacts")) {
      const [id, locationId] = params as [string, string];
      const row = this.contacts.get(id);
      if (!row || row.location_id !== locationId) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [{ email: row.email, phone: row.phone }], rowCount: 1 };
    }
    throw new Error(`FakePool: unhandled SQL: ${text}`);
  }

  async connect(): Promise<PoolClientLike> {
    return {
      query: (text: string, params?: unknown[]) => this.query(text, params),
      release: () => undefined,
    };
  }
}

class FakeRedis implements SchedulerRedis {
  kv = new Map<string, string>();
  zsets = new Map<string, Map<string, number>>();

  async incr(key: string): Promise<number> {
    const v = (Number(this.kv.get(key) ?? "0") || 0) + 1;
    this.kv.set(key, String(v));
    return v;
  }

  async expire(_key: string, _seconds: number): Promise<number> {
    return 1;
  }

  async get(key: string): Promise<string | null> {
    return this.kv.get(key) ?? null;
  }

  async set(key: string, value: string, ...args: (string | number)[]): Promise<string | null> {
    if (args.includes("NX") && this.kv.has(key)) {
      return null;
    }
    this.kv.set(key, value);
    return "OK";
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    let set = this.zsets.get(key);
    if (!set) {
      set = new Map();
      this.zsets.set(key, set);
    }
    set.set(member, score);
    return 1;
  }

  async zrangebyscore(key: string, min: number, max: number): Promise<string[]> {
    const set = this.zsets.get(key);
    if (!set) {
      return [];
    }
    return [...set.entries()]
      .filter(([, score]) => score >= min && score <= max)
      .sort((a, b) => a[1] - b[1])
      .map(([member]) => member);
  }

  async zrem(key: string, member: string): Promise<number> {
    const set = this.zsets.get(key);
    if (!set) {
      return 0;
    }
    return set.delete(member) ? 1 : 0;
  }

  async quit(): Promise<unknown> {
    return undefined;
  }
}

class FakeNats {
  publishes: Array<{ subject: string; msg: NatsMessage }> = [];
  subscriptions: Array<{
    subject: string;
    handler: (msg: NatsMessage) => Promise<void> | void;
    opts?: { durable?: string };
  }> = [];
  ops: string[];
  failSubjects = new Set<string>();

  constructor(ops: string[]) {
    this.ops = ops;
  }

  async publish(subject: string, msg: NatsMessage): Promise<void> {
    this.ops.push(`publish:${subject}`);
    if (this.failSubjects.has(subject)) {
      throw new Error(`fake publish failure for ${subject}`);
    }
    this.publishes.push({ subject, msg });
  }

  async subscribe(
    subject: string,
    handler: (msg: NatsMessage) => Promise<void> | void,
    opts?: { durable?: string },
  ): Promise<void> {
    this.subscriptions.push({ subject, handler, opts });
  }

  async close(): Promise<void> {
    return undefined;
  }

  published(subject: string): NatsMessage[] {
    return this.publishes.filter((p) => p.subject === subject).map((p) => p.msg);
  }
}

let ops: string[];
let pool: FakePool;
let redis: FakeRedis;
let nats: FakeNats;
let nowMs: number;
let originalFetch: typeof fetch;

const DEMO_WAIT_SECONDS = 10;

function nowFn(): Date {
  return new Date(nowMs);
}

function executorDeps(extra: Partial<ExecutorDeps> = {}): ExecutorDeps {
  return {
    pool,
    redis,
    publish: async (subject, msg) => {
      await nats.publish(subject, msg);
    },
    publishDlq: async (msg) => {
      await nats.publish("dlq.workflow.step", msg);
    },
    nowFn,
    backoffMs: () => 1000,
    ...extra,
  };
}

function handlers(extra: Record<string, unknown> = {}) {
  return createWorkflowHandlers({
    pool,
    redis,
    publish: async (subject, msg) => {
      await nats.publish(subject, msg);
    },
    ...extra,
    demoWaitSeconds: DEMO_WAIT_SECONDS,
    nowFn,
  });
}

function leadEvent(overrides: Record<string, unknown> = {}): NatsMessage {
  return {
    eventId: "evt-1",
    locationId: "loc_123",
    traceId: "trace-1",
    at: new Date().toISOString(),
    leadId: "lead_1",
    email: "a@example.com",
    phone: "+15550001111",
    name: "Asha",
    ...overrides,
  };
}

function stubFetch(): void {
  process.env.CONTROL_API_URL = "http://control-api:3000";
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, opts: any) => {
    const body = JSON.parse(opts.body as string) as { token: string };
    if (body.token === "good-token") {
      return {
        status: 200,
        json: async () => ({ type: "location", agencyId: "ag1", locationId: "loc_123" }),
      };
    }
    if (body.token === "other-token") {
      return {
        status: 200,
        json: async () => ({ type: "location", agencyId: "ag1", locationId: "loc_456" }),
      };
    }
    return { status: 401, json: async () => ({}) };
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  ops = [];
  pool = new FakePool(ops);
  redis = new FakeRedis();
  nats = new FakeNats(ops);
  nowMs = Date.parse("2026-12-05T00:00:00Z");
  stubFetch();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function buildApp() {
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  registerWorkflowRoutes(app, { pool, redis, nowFn });
  return app;
}

describe("workflow routes", () => {
  it("POST creates a workflow (201); GET returns it; unknown id is 404", async () => {
    const app = await buildApp();
    const created = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/workflows",
      headers: { authorization: "Bearer good-token" },
      payload: {
        name: "welcome",
        steps: [
          { kind: "wait", seconds: 5 },
          { kind: "send_sms", body: "hello" },
        ],
      },
    });
    assert.equal(created.statusCode, 201);
    const workflow = JSON.parse(created.body).workflow;
    assert.equal(workflow.name, "welcome");
    assert.equal(workflow.steps.length, 2);

    const fetched = await app.inject({
      method: "GET",
      url: `/v1/locations/loc_123/workflows/${workflow.id}`,
      headers: { authorization: "Bearer good-token" },
    });
    assert.equal(fetched.statusCode, 200);
    assert.equal(JSON.parse(fetched.body).workflow.id, workflow.id);

    const missing = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/workflows/nope",
      headers: { authorization: "Bearer good-token" },
    });
    assert.equal(missing.statusCode, 404);
    await app.close();
  });

  it("POST validation: bad kind, empty steps, wait without seconds, send without body, move without stage, webhook without url are all 400", async () => {
    const app = await buildApp();
    const cases: unknown[] = [
      { name: "x", steps: [] },
      { name: "x", steps: [{ kind: "explode" }] },
      { name: "x", steps: [{ kind: "wait" }] },
      { name: "x", steps: [{ kind: "wait", seconds: 0 }] },
      { name: "x", steps: [{ kind: "send_sms" }] },
      { name: "x", steps: [{ kind: "send_email", body: "  " }] },
      { name: "x", steps: [{ kind: "move_pipeline" }] },
      { name: "x", steps: [{ kind: "webhook" }] },
      { name: "", steps: [{ kind: "wait", seconds: 1 }] },
    ];
    for (const payload of cases) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/locations/loc_123/workflows",
        headers: { authorization: "Bearer good-token" },
        payload: payload as Record<string, unknown>,
      });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
    }
    await app.close();
  });

  it("no token is 401; other-location token is 403; executions list is location-scoped", async () => {
    const app = await buildApp();
    pool.seedContact("loc_123", "contact-1", "lead_1");
    await handlers().handleLeadCreated(leadEvent());
    const noToken = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/executions",
    });
    assert.equal(noToken.statusCode, 401);
    const wrongLocation = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/executions",
      headers: { authorization: "Bearer other-token" },
    });
    assert.equal(wrongLocation.statusCode, 403);
    const own = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/executions",
      headers: { authorization: "Bearer good-token" },
    });
    assert.equal(own.statusCode, 200);
    assert.equal(JSON.parse(own.body).executions.length, 1);
    const other = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_456/executions",
      headers: { authorization: "Bearer other-token" },
    });
    assert.equal(JSON.parse(other.body).executions.length, 0);
    await app.close();
  });
});

describe("lead.created enrolment + new-lead run", () => {
  it("enrols once and runs wait -> sms -> wait -> email in order with DEMO_WAIT_SECONDS waits", async () => {
    pool.seedContact("loc_123", "contact-1", "lead_1");
    const h = handlers();
    assert.equal(await h.handleLeadCreated(leadEvent()), "enrolled");
    const exec = await findExecutionForContact(
      pool,
      "loc_123",
      [...pool.workflows.values()][0].id,
      "contact-1",
    );
    assert.ok(exec);
    assert.equal(exec.status, "running");
    assert.equal(exec.currentStep, 0);
    // Due immediately (first wait starts now).
    assert.deepEqual(await redis.zrangebyscore(DUE_SET_KEY, 0, nowMs), [exec.id]);

    // Tick 1: wait 10s -> next run at now+10s, step 1.
    await tick(executorDeps());
    let after = await findExecutionForContact(pool, "loc_123", exec.workflowId, "contact-1");
    assert.equal(after?.currentStep, 1);
    assert.equal(after?.nextRunAt, new Date(nowMs + 10_000).toISOString());
    assert.equal(nats.published("message.send.requested").length, 0);

    // Not due yet: a tick before the wait elapses does nothing.
    await tick(executorDeps());
    after = await findExecutionForContact(pool, "loc_123", exec.workflowId, "contact-1");
    assert.equal(after?.currentStep, 1);

    // Tick 2 (10s later): send SMS — sent_actions row BEFORE the publish.
    nowMs += 10_000;
    ops.length = 0;
    await tick(executorDeps());
    after = await findExecutionForContact(pool, "loc_123", exec.workflowId, "contact-1");
    assert.equal(after?.currentStep, 2);
    assert.equal(pool.sentActions.size, 1);
    const sms = nats.published("message.send.requested");
    assert.equal(sms.length, 1);
    assert.equal(sms[0].channel, "sms");
    assert.equal(sms[0].contactId, "contact-1");
    // `to` comes from the enrolled contact's phone (no step-level `to`).
    assert.equal(sms[0].to, "+15550001111");
    assert.equal(sms[0].idempotencyKey, `${exec.id}:1`);
    assert.ok(ops.indexOf("sent_actions:insert") < ops.indexOf("publish:message.send.requested"));

    // Tick 3: second wait.
    await tick(executorDeps());
    after = await findExecutionForContact(pool, "loc_123", exec.workflowId, "contact-1");
    assert.equal(after?.currentStep, 3);
    assert.equal(after?.nextRunAt, new Date(nowMs + 10_000).toISOString());

    // Tick 4 (10s later): send email, workflow completes.
    nowMs += 10_000;
    await tick(executorDeps());
    after = await findExecutionForContact(pool, "loc_123", exec.workflowId, "contact-1");
    assert.equal(after?.status, "completed");
    assert.equal(after?.currentStep, 3);
    const email = nats.published("message.send.requested").filter((m) => m.channel === "email");
    assert.equal(email.length, 1);
    // `to` comes from the enrolled contact's email (no step-level `to`).
    assert.equal(email[0].to, "a@example.com");
    assert.equal(pool.sentActions.size, 2);
    assert.deepEqual(await redis.zrangebyscore(DUE_SET_KEY, 0, nowMs + 60_000), []);
  });

  it("a step with an explicit 'to' uses it instead of the contact address", async () => {
    const wf = await createWorkflow(pool, "loc_123", "new-lead", [
      { kind: "send_sms", body: "hi", to: "+15559998888" },
      { kind: "send_email", body: "hello", to: "other@example.com" },
    ]);
    pool.seedContact("loc_123", "contact-1", "lead_1");
    await handlers().handleLeadCreated(leadEvent());
    const exec = await findExecutionForContact(pool, "loc_123", wf.id, "contact-1");
    assert.ok(exec);
    await tick(executorDeps());
    await tick(executorDeps());
    const sends = nats.published("message.send.requested");
    assert.equal(sends.length, 2);
    assert.equal(sends[0].to, "+15559998888");
    assert.equal(sends[1].to, "other@example.com");
    assert.equal(pool.executions.get(exec!.id)?.status, "completed");
  });

  it("a send step with no step 'to' and no contact address retries 3x then DLQs without publishing or recording a send", async () => {
    const wf = await createWorkflow(pool, "loc_123", "new-lead", [
      { kind: "send_sms", body: "hi" },
    ]);
    pool.seedContact("loc_123", "contact-1", "lead_1", { phone: null, email: null });
    await handlers().handleLeadCreated(leadEvent());
    const exec = await findExecutionForContact(pool, "loc_123", wf.id, "contact-1");
    assert.ok(exec);
    const deps = executorDeps();
    // Attempts 1-3: still running, rescheduled 1s out each time.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await tick(deps);
      assert.equal(pool.executions.get(exec!.id)?.status, "running", `after attempt ${attempt}`);
      assert.equal(pool.steps.get(`${exec!.id}|0`)?.attempts, attempt);
      nowMs += 1000;
    }
    // Attempt 4 (initial + 3 retries): DLQ + failed.
    await tick(deps);
    assert.equal(pool.executions.get(exec!.id)?.status, "failed");
    assert.equal(pool.steps.get(`${exec!.id}|0`)?.attempts, 4);
    // Nothing was ever published or recorded as sent.
    assert.equal(nats.published("message.send.requested").length, 0);
    assert.equal(pool.sentActions.size, 0);
    const dlq = nats.published("dlq.workflow.step");
    assert.equal(dlq.length, 1);
    assert.match((dlq[0].original as Record<string, unknown>).error as string, /no phone/);
  });

  it("duplicate delivery of the same lead does not double-enrol", async () => {
    pool.seedContact("loc_123", "contact-1", "lead_1");
    const h = handlers();
    assert.equal(await h.handleLeadCreated(leadEvent()), "enrolled");
    assert.equal(await h.handleLeadCreated(leadEvent()), "duplicate");
    assert.equal(await h.handleLeadCreated(leadEvent({ eventId: "evt-2" })), "duplicate");
    assert.equal(pool.executions.size, 1);
  });

  it("lead for an unknown contact throws (NATS redelivers) and enrols nothing", async () => {
    // v5: handleLeadCreated now polls up to 120s before throwing; use a
    // short timeout here so this test stays fast — behaviour is the same.
    const h = handlers({ contactPollIntervalMs: 10, contactWaitTimeoutMs: 50 });
    await assert.rejects(() => h.handleLeadCreated(leadEvent()), /contact not found yet/);
    assert.equal(pool.executions.size, 0);
  });

  it("a second location enrols separately; same lead id in another location is a different enrolment", async () => {
    pool.seedContact("loc_123", "contact-1", "lead_1");
    pool.seedContact("loc_456", "contact-2", "lead_1");
    const h = handlers();
    await h.handleLeadCreated(leadEvent());
    await h.handleLeadCreated(leadEvent({ locationId: "loc_456" }));
    assert.equal(pool.executions.size, 2);
    assert.equal(pool.workflows.size, 2);
  });
});

describe("appointment handlers", () => {
  it("appointment.booked moves the pipeline to Booked", async () => {
    pool.seedContact("loc_123", "contact-1");
    const h = handlers();
    await h.handleAppointmentBooked({
      eventId: "evt-b",
      locationId: "loc_123",
      traceId: "trace-b",
      at: new Date().toISOString(),
      appointmentId: "appt-1",
      contactId: "contact-1",
    });
    assert.equal(pool.contacts.get("contact-1")?.pipeline_stage, "Booked");
  });

  it("appointment.booked for an unknown contact throws", async () => {
    const h = handlers();
    await assert.rejects(
      () =>
        h.handleAppointmentBooked({
          eventId: "evt-b",
          locationId: "loc_123",
          traceId: "trace-b",
          at: new Date().toISOString(),
          appointmentId: "appt-1",
          contactId: "ghost",
        }),
      /not found/,
    );
  });

  it("appointment.completed sends the review SMS once, even on redelivery", async () => {
    pool.seedContact("loc_123", "contact-1", "lead_1");
    const h = handlers();
    await h.handleLeadCreated(leadEvent());
    const completed: NatsMessage = {
      eventId: "evt-c",
      locationId: "loc_123",
      traceId: "trace-c",
      at: new Date().toISOString(),
      appointmentId: "appt-1",
      contactId: "contact-1",
    };
    await h.handleAppointmentCompleted(completed);
    await h.handleAppointmentCompleted(completed);
    const sends = nats
      .published("message.send.requested")
      .filter((m) => (m.body as string).includes("review"));
    assert.equal(sends.length, 1);
    assert.equal(sends[0].channel, "sms");
    assert.equal(sends[0].idempotencyKey, "review:loc_123:contact-1:appt-1");
    // `to` is the contact's phone from crm.contacts (no step-level `to`).
    assert.equal(sends[0].to, "+15550001111");
  });

  it("appointment.completed for a contact with no phone throws (JetStream redelivers) and publishes nothing", async () => {
    pool.seedContact("loc_123", "contact-1", "lead_1", { phone: null, email: null });
    const h = handlers();
    await h.handleLeadCreated(leadEvent());
    await assert.rejects(
      () =>
        h.handleAppointmentCompleted({
          eventId: "evt-c",
          locationId: "loc_123",
          traceId: "trace-c",
          at: new Date().toISOString(),
          appointmentId: "appt-1",
          contactId: "contact-1",
        }),
      /no phone/,
    );
    // No review SMS published and no sent_actions row recorded, so the
    // redelivery re-resolves the address instead of skipping the send.
    assert.equal(nats.published("message.send.requested").length, 0);
    assert.equal(pool.sentActions.size, 0);
  });
});

describe("step failure, DLQ, replay", () => {
  async function failingSetup(): Promise<string> {
    // A "new-lead" workflow whose only step always fails (webhook 500).
    const wf = await createWorkflow(pool, "loc_123", "new-lead", [
      { kind: "webhook", url: "http://bad/x" },
    ]);
    pool.seedContact("loc_123", "contact-1", "lead_1");
    await handlers().handleLeadCreated(leadEvent());
    const exec = await findExecutionForContact(pool, "loc_123", wf.id, "contact-1");
    assert.ok(exec);
    return exec.id;
  }

  it("retries 3x with backoff, then publishes dlq.workflow.step and fails the execution", async () => {
    const execId = await failingSetup();
    const failingFetch = (async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
    const deps = executorDeps({ fetchImpl: failingFetch });
    // Attempts 1-3: still running, rescheduled 1s out each time.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await tick(deps);
      const exec = pool.executions.get(execId)!;
      assert.equal(exec.status, "running", `after attempt ${attempt}`);
      assert.equal(pool.steps.get(`${execId}|0`)?.attempts, attempt);
      assert.equal(nats.published("dlq.workflow.step").length, 0);
      nowMs += 1000;
    }
    // Attempt 4 (initial + 3 retries): DLQ + failed.
    await tick(deps);
    const exec = pool.executions.get(execId)!;
    assert.equal(exec.status, "failed");
    assert.equal(pool.steps.get(`${execId}|0`)?.attempts, 4);
    const dlq = nats.published("dlq.workflow.step");
    assert.equal(dlq.length, 1);
    assert.equal((dlq[0].original as Record<string, unknown>).executionId, execId);
  });

  it("POST /v1/dlq/:id/replay re-enqueues a failed execution (by execution id and by step id); unknown id is 404", async () => {
    const execId = await failingSetup();
    const failingFetch = (async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
    const deps = executorDeps({ fetchImpl: failingFetch });
    for (let i = 0; i < 4; i += 1) {
      await tick(deps);
      nowMs += 1000;
    }
    assert.equal(pool.executions.get(execId)?.status, "failed");
    const stepId = pool.steps.get(`${execId}|0`)!.id;

    const app = await buildApp();
    const byExecution = await app.inject({
      method: "POST",
      url: `/v1/dlq/${execId}/replay`,
    });
    assert.equal(byExecution.statusCode, 202);
    assert.equal(JSON.parse(byExecution.body).status, "replayed");
    assert.equal(pool.executions.get(execId)?.status, "running");
    assert.deepEqual(await redis.zrangebyscore(DUE_SET_KEY, 0, Number.MAX_SAFE_INTEGER), [execId]);

    // Fail it again, then replay by step id.
    for (let i = 0; i < 4; i += 1) {
      await tick(deps);
      nowMs += 1000;
    }
    assert.equal(pool.executions.get(execId)?.status, "failed");
    const byStep = await app.inject({
      method: "POST",
      url: `/v1/dlq/${stepId}/replay`,
    });
    assert.equal(byStep.statusCode, 202);
    assert.equal(pool.executions.get(execId)?.status, "running");

    const unknown = await app.inject({ method: "POST", url: "/v1/dlq/nope/replay" });
    assert.equal(unknown.statusCode, 404);
    await app.close();
  });

  it("a crashing publish after sent_actions is recorded does not double-send on retry", async () => {
    const wf = await createWorkflow(pool, "loc_123", "new-lead", [
      { kind: "send_sms", body: "hi" },
    ]);
    pool.seedContact("loc_123", "contact-1", "lead_1");
    await handlers().handleLeadCreated(leadEvent());
    const exec = await findExecutionForContact(pool, "loc_123", wf.id, "contact-1");
    assert.ok(exec);
    // First tick: publish throws AFTER the row was written.
    nats.failSubjects.add("message.send.requested");
    await tick(executorDeps());
    assert.equal(pool.sentActions.size, 1);
    assert.equal(nats.published("message.send.requested").length, 0);
    // Retry ticks: the recorded row makes the step skip the republish.
    nats.failSubjects.delete("message.send.requested");
    nowMs += 1000;
    await tick(executorDeps());
    assert.equal(pool.sentActions.size, 1);
    assert.equal(nats.published("message.send.requested").length, 0);
    assert.equal(pool.executions.get(exec!.id)?.status, "completed");
  });
});

describe("durables", () => {
  it("subscribes with service-specific durables, not the subject-derived default", async () => {
    await subscribeWorkflowHandlers(nats, handlers());
    assert.equal(nats.subscriptions.length, 3);
    const bySubject = new Map(nats.subscriptions.map((s) => [s.subject, s.opts?.durable]));
    assert.equal(bySubject.get("lead.created"), "poc1-workflow-engine-lead-created");
    assert.equal(bySubject.get("appointment.booked"), "poc1-workflow-engine-appointment-booked");
    assert.equal(bySubject.get("appointment.completed"), "poc1-workflow-engine-appointment-completed");
    // None of them is the subject-derived default another service would share.
    assert.notEqual(bySubject.get("lead.created"), "poc1-lead-created");
    assert.equal(DURABLES.leadCreated, "poc1-workflow-engine-lead-created");
  });
});

describe("move_pipeline step", () => {
  it("updates crm.contacts pipeline_stage directly", async () => {
    const wf = await createWorkflow(pool, "loc_123", "new-lead", [
      { kind: "move_pipeline", stage: "Booked" },
    ]);
    pool.seedContact("loc_123", "contact-1", "lead_1");
    await handlers().handleLeadCreated(leadEvent());
    const exec = await findExecutionForContact(pool, "loc_123", wf.id, "contact-1");
    assert.ok(exec);
    await tick(executorDeps());
    assert.equal(pool.contacts.get("contact-1")?.pipeline_stage, "Booked");
    assert.equal(pool.executions.get(exec!.id)?.status, "completed");
  });
});
