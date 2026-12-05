/**
 * contact-crm unit tests (in-VM, no Docker/Postgres/NATS needed).
 * FakePool mirrors the real SQL semantics (UNIQUE + ON CONFLICT + mapping)
 * so the dedupe logic is tested, not just mocked away.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { errorHandler } from "@poc1/common";
import type { NatsMessage } from "@poc1/common";
import { normalizeLeadEvent, createLeadHandler } from "../src/consumer.ts";
import type { PoolClientLike, PoolLike } from "../src/store.ts";
import { upsertContactForLead } from "../src/store.ts";
import { registerContactRoutes } from "../src/routes.ts";

type Row = Record<string, any>;

class FakePool implements PoolLike {
  contacts = new Map<string, Row>();
  byEmail = new Map<string, string>();
  byPhone = new Map<string, string>();
  leads = new Map<string, string>();
  seq = 0;

  private now(): string {
    return new Date().toISOString();
  }

  private newRow(locationId: string, email: string | null, phone: string | null, name: string | null): Row {
    this.seq += 1;
    return {
      id: `contact-${this.seq}`,
      location_id: locationId,
      email,
      phone,
      name,
      pipeline_stage: "New",
      created_at: this.now(),
      updated_at: this.now(),
    };
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number | null }> {
    if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK" || text.includes("SELECT 1")) {
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    }
    // Stale-mapping delete (orphan-mapping recovery). Must come before the
    // mapping-lookup branch: the DELETE text also contains "FROM crm.contact_leads".
    if (text.includes("DELETE FROM crm.contact_leads")) {
      const [locationId, leadId] = params as [string, string];
      this.leads.delete(`${locationId}|${leadId}`);
      return { rows: [], rowCount: 1 };
    }
    // Lead -> contact lookup (findContactByLeadId).
    if (text.includes("FROM crm.contacts") && text.includes("contact_leads")) {
      const [locationId, leadId] = params as [string, string];
      const contactId = this.leads.get(`${locationId}|${leadId}`);
      const row = contactId ? this.contacts.get(contactId) : undefined;
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    // Mapping lookup.
    if (text.includes("FROM crm.contact_leads")) {
      const [locationId, leadId] = params as [string, string];
      const contactId = this.leads.get(`${locationId}|${leadId}`);
      return { rows: contactId ? [{ contact_id: contactId }] : [], rowCount: contactId ? 1 : 0 };
    }
    // Email upsert.
    if (text.includes("ON CONFLICT (location_id, email)")) {
      const [locationId, email, phone, name] = params as [string, string, string | null, string | null];
      const emailKey = `${locationId}|${email}`;
      const phoneKey = phone ? `${locationId}|${phone}` : null;
      const existingId = this.byEmail.get(emailKey);
      if (phoneKey) {
        const phoneOwner = this.byPhone.get(phoneKey);
        if (phoneOwner && phoneOwner !== existingId) {
          const err: any = new Error("duplicate key value violates unique constraint");
          err.code = "23505";
          throw err;
        }
      }
      if (existingId) {
        const row = this.contacts.get(existingId)!;
        if (phone) {
          if (row.phone) this.byPhone.delete(`${locationId}|${row.phone}`);
          row.phone = phone;
          this.byPhone.set(phoneKey!, existingId);
        }
        if (name) row.name = name;
        row.updated_at = this.now();
        return { rows: [{ ...row, inserted: false }], rowCount: 1 };
      }
      const row = this.newRow(locationId, email, phone, name);
      this.contacts.set(row.id, row);
      this.byEmail.set(emailKey, row.id);
      if (phoneKey) this.byPhone.set(phoneKey, row.id);
      return { rows: [{ ...row, inserted: true }], rowCount: 1 };
    }
    // Phone-only upsert.
    if (text.includes("ON CONFLICT (location_id, phone)")) {
      const [locationId, phone, name] = params as [string, string, string | null];
      const phoneKey = `${locationId}|${phone}`;
      const existingId = this.byPhone.get(phoneKey);
      if (existingId) {
        const row = this.contacts.get(existingId)!;
        if (name) row.name = name;
        row.updated_at = this.now();
        return { rows: [{ ...row, inserted: false }], rowCount: 1 };
      }
      const row = this.newRow(locationId, null, phone, name);
      this.contacts.set(row.id, row);
      this.byPhone.set(phoneKey, row.id);
      return { rows: [{ ...row, inserted: true }], rowCount: 1 };
    }
    // Mapping insert.
    if (text.includes("INSERT INTO crm.contact_leads")) {
      const [locationId, leadId, contactId] = params as [string, string, string];
      this.leads.set(`${locationId}|${leadId}`, contactId);
      return { rows: [], rowCount: 1 };
    }
    // Phone-owner merge update. Enforces UNIQUE(location_id, email) like
    // real Postgres: a merge that would steal another contact's email throws
    // 23505 instead of silently succeeding.
    if (text.includes("UPDATE crm.contacts")) {
      const [email, name, id] = params as [string, string | null, string];
      const row = this.contacts.get(id)!;
      const clash = this.byEmail.get(`${row.location_id}|${email}`);
      if (clash && clash !== id) {
        const err: any = new Error("duplicate key value violates unique constraint");
        err.code = "23505";
        throw err;
      }
      if (row.email) this.byEmail.delete(`${row.location_id}|${row.email}`);
      row.email = email;
      if (name) row.name = name;
      row.updated_at = this.now();
      this.byEmail.set(`${row.location_id}|${email}`, id);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    // Lookup by id.
    if (text.includes("FROM crm.contacts WHERE id")) {
      const [contactId] = params as [string];
      const row = this.contacts.get(contactId);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    // Lookup by email.
    if (text.includes("AND email = $2")) {
      const [locationId, email] = params as [string, string];
      const id = this.byEmail.get(`${locationId}|${email}`);
      const row = id ? this.contacts.get(id) : undefined;
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    // Lookup by phone.
    if (text.includes("AND phone = $2")) {
      const [locationId, phone] = params as [string, string];
      const id = this.byPhone.get(`${locationId}|${phone}`);
      const row = id ? this.contacts.get(id) : undefined;
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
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
    source: "form",
    ...overrides,
  };
}

describe("normalizeLeadEvent", () => {
  it("parses the canonical top-level shape", () => {
    const input = normalizeLeadEvent(leadEvent());
    assert.equal(input?.locationId, "loc_123");
    assert.equal(input?.leadId, "lead_1");
    assert.equal(input?.email, "a@example.com");
  });

  it("parses nested contact / lead shapes", () => {
    const nested = leadEvent({ email: undefined, phone: undefined, name: undefined });
    delete (nested as any).email;
    delete (nested as any).phone;
    delete (nested as any).name;
    (nested as any).contact = { email: "b@example.com", phone: "+15550002222", name: "Ben" };
    assert.equal(normalizeLeadEvent(nested)?.email, "b@example.com");
    const nestedLead = leadEvent({ email: undefined });
    delete (nestedLead as any).email;
    (nestedLead as any).lead = { email: "c@example.com" };
    assert.equal(normalizeLeadEvent(nestedLead)?.email, "c@example.com");
  });

  it("falls back to lead_id / id for the lead id", () => {
    const event = leadEvent({ leadId: undefined });
    delete (event as any).leadId;
    (event as any).lead_id = "lead_9";
    assert.equal(normalizeLeadEvent(event)?.leadId, "lead_9");
  });

  it("rejects events with no lead id, no location, or no email AND no phone", () => {
    assert.equal(normalizeLeadEvent(leadEvent({ leadId: "" })), null);
    assert.equal(normalizeLeadEvent(leadEvent({ locationId: "" })), null);
    assert.equal(normalizeLeadEvent(leadEvent({ email: "", phone: "" })), null);
    assert.notEqual(normalizeLeadEvent(leadEvent({ email: "" })), null);
  });

  it("rejects null, arrays and non-objects without throwing", () => {
    assert.equal(normalizeLeadEvent(null as any), null);
    assert.equal(normalizeLeadEvent([] as any), null);
    assert.equal(normalizeLeadEvent(42 as any), null);
    assert.equal(normalizeLeadEvent("lead" as any), null);
  });

  it("falls through empty strings to nested values and lowercases email", () => {
    const event = leadEvent({ leadId: "", email: "" });
    (event as any).contact = {
      leadId: "lead_nested",
      email: "Mixed@Example.COM",
      phone: "+15550003333",
    };
    const input = normalizeLeadEvent(event);
    assert.equal(input?.leadId, "lead_nested");
    assert.equal(input?.email, "mixed@example.com");
  });
});

describe("handleLeadCreated (dedupe)", () => {
  let pool: FakePool;
  let dlq: NatsMessage[];

  beforeEach(() => {
    pool = new FakePool();
    dlq = [];
  });

  function handler() {
    return createLeadHandler({
      pool,
      publishDlq: async (original) => {
        dlq.push(original);
      },
    });
  }

  it("first delivery creates one contact; redelivery is a duplicate no-op", async () => {
    const handle = handler();
    assert.equal(await handle(leadEvent()), "created");
    assert.equal(await handle(leadEvent()), "duplicate");
    assert.equal(pool.contacts.size, 1);
    assert.equal(pool.leads.size, 1);
  });

  it("same email in another location creates a second contact", async () => {
    const handle = handler();
    await handle(leadEvent());
    await handle(leadEvent({ locationId: "loc_456", leadId: "lead_2" }));
    assert.equal(pool.contacts.size, 2);
  });

  it("same email, same location, new lead updates the contact (no duplicate)", async () => {
    const handle = handler();
    assert.equal(await handle(leadEvent()), "created");
    const outcome = await handle(leadEvent({ leadId: "lead_2", phone: "+15550009999" }));
    assert.equal(outcome, "updated");
    assert.equal(pool.contacts.size, 1);
    const [contact] = [...pool.contacts.values()];
    assert.equal(contact.phone, "+15550009999");
    assert.equal(pool.leads.size, 2);
  });

  it("same phone with a new email merges into the phone owner", async () => {
    const handle = handler();
    await handle(leadEvent());
    const outcome = await handle(
      leadEvent({ leadId: "lead_2", email: "new@example.com", phone: "+15550001111" }),
    );
    assert.equal(outcome, "updated");
    assert.equal(pool.contacts.size, 1);
    const [contact] = [...pool.contacts.values()];
    assert.equal(contact.email, "new@example.com");
  });

  it("phone-only leads upsert by phone and redeliver as duplicate", async () => {
    const handle = handler();
    const event = leadEvent({ email: "" });
    assert.equal(await handle(event), "created");
    assert.equal(await handle(event), "duplicate");
    assert.equal(pool.contacts.size, 1);
  });

  it("unusable events go to DLQ and create nothing", async () => {
    const handle = handler();
    assert.equal(await handle(leadEvent({ email: "", phone: "" })), "dlq");
    assert.equal(await handle(leadEvent({ locationId: "" })), "dlq");
    assert.equal(dlq.length, 2);
    assert.equal(pool.contacts.size, 0);
  });

  it("three-way collision (email->A, phone->B) goes to DLQ, keeps both contacts", async () => {
    const handle = handler();
    await handle(leadEvent({ leadId: "lead_a", email: "a@example.com", phone: "+15550001111" }));
    await handle(leadEvent({ leadId: "lead_b", email: "b@example.com", phone: "+15550002222" }));
    const outcome = await handle(
      leadEvent({ leadId: "lead_c", email: "a@example.com", phone: "+15550002222" }),
    );
    assert.equal(outcome, "dlq");
    assert.equal(dlq.length, 1);
    assert.equal(pool.contacts.size, 2);
  });

  it("email case is normalised: Mixed@Example.com and mixed@example.com are one contact", async () => {
    const handle = handler();
    assert.equal(await handle(leadEvent({ email: "Mixed@Example.COM" })), "created");
    assert.equal(
      await handle(leadEvent({ leadId: "lead_2", email: "mixed@example.com" })),
      "updated",
    );
    assert.equal(pool.contacts.size, 1);
    const [contact] = [...pool.contacts.values()];
    assert.equal(contact.email, "mixed@example.com");
  });

  it("orphan mapping (mapping without contact) recovers instead of recursing", async () => {
    const handle = handler();
    pool.leads.set("loc_123|lead_orphan", "contact-does-not-exist");
    assert.equal(await handle(leadEvent({ leadId: "lead_orphan" })), "created");
    assert.equal(pool.contacts.size, 1);
    assert.equal(pool.leads.get("loc_123|lead_orphan"), [...pool.contacts.keys()][0]);
  });

  // NOTE: this proves the fake's atomicity, not real Postgres row locking —
  // the true race check is a Mac integration test (two parallel POSTs).
  it("concurrent duplicate deliveries still create one contact", async () => {
    const handle = handler();
    const results = await Promise.all([handle(leadEvent()), handle(leadEvent())]);
    assert.ok(results.includes("created"));
    assert.equal(pool.contacts.size, 1);
    assert.equal(pool.leads.size, 1);
  });
});

describe("contact routes", () => {
  let pool: FakePool;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    pool = new FakePool();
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
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function seed() {
    const { contact } = await upsertContactForLead(pool, {
      locationId: "loc_123",
      leadId: "lead_1",
      email: "a@example.com",
      phone: "+15550001111",
      name: "Asha",
    });
    return contact;
  }

  it("GET by lead id returns the contact; unknown lead returns 404", async () => {
    await seed();
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerContactRoutes(app, pool);
    const ok = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/contacts/lead/lead_1",
      headers: { authorization: "Bearer good-token" },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(JSON.parse(ok.body).contact.email, "a@example.com");
    const missing = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/contacts/lead/nope",
      headers: { authorization: "Bearer good-token" },
    });
    assert.equal(missing.statusCode, 404);
    await app.close();
  });

  it("GET by id works; no token is 401; other-location token is 403", async () => {
    const contact = await seed();
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerContactRoutes(app, pool);
    const ok = await app.inject({
      method: "GET",
      url: `/v1/locations/loc_123/contacts/${contact.id}`,
      headers: { authorization: "Bearer good-token" },
    });
    assert.equal(ok.statusCode, 200);
    const noToken = await app.inject({
      method: "GET",
      url: `/v1/locations/loc_123/contacts/${contact.id}`,
    });
    assert.equal(noToken.statusCode, 401);
    const wrongLocation = await app.inject({
      method: "GET",
      url: `/v1/locations/loc_123/contacts/${contact.id}`,
      headers: { authorization: "Bearer other-token" },
    });
    assert.equal(wrongLocation.statusCode, 403);
    await app.close();
  });

  it("GET list by email returns the contact; unknown email returns an empty list", async () => {
    await seed();
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerContactRoutes(app, pool);
    const found = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/contacts?email=a@example.com",
      headers: { authorization: "Bearer good-token" },
    });
    assert.equal(JSON.parse(found.body).contacts.length, 1);
    const empty = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/contacts?email=nope@example.com",
      headers: { authorization: "Bearer good-token" },
    });
    assert.equal(JSON.parse(empty.body).contacts.length, 0);
    await app.close();
  });

  it("bad token is 401", async () => {
    await seed();
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerContactRoutes(app, pool);
    const res = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/contacts",
      headers: { authorization: "Bearer bad-token" },
    });
    assert.equal(res.statusCode, 401);
    await app.close();
  });

  it("both email and phone filters is 400", async () => {
    await seed();
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerContactRoutes(app, pool);
    const res = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/contacts?email=a@example.com&phone=+15550001111",
      headers: { authorization: "Bearer good-token" },
    });
    assert.equal(res.statusCode, 400);
    await app.close();
  });
});
