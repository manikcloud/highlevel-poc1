/**
 * calendar-svc tests (in-VM, no Docker/Postgres/NATS needed).
 * FakePool mirrors the real SQL semantics (overlap clash check + the
 * UNIQUE(location_id, calendar_id, starts_at) guard) so the 201/409 logic
 * is tested, not just mocked away. Auth is stubbed via global fetch, and
 * NATS publish is a capturing stub.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { errorHandler } from "@poc1/common";
import type { NatsMessage } from "@poc1/common";
import type { PoolClientLike, PoolLike } from "../src/store.ts";
import { registerCalendarRoutes } from "../src/routes.ts";

type Row = Record<string, any>;

class FakePool implements PoolLike {
  appointments = new Map<string, Row>();
  seq = 0;

  private now(): string {
    return new Date().toISOString();
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number | null }> {
    if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK" || text.includes("SELECT 1")) {
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    }
    // Overlap clash check: starts_at < $3 (new endsAt) AND ends_at > $4 (new startsAt).
    if (text.includes("FROM calendar.appointments") && text.includes("starts_at < $3")) {
      const [locationId, calendarId, endsAt, startsAt] = params as [string, string, string, string];
      const clash = [...this.appointments.values()].find(
        (r) =>
          r.location_id === locationId &&
          r.calendar_id === calendarId &&
          r.starts_at < endsAt &&
          r.ends_at > startsAt,
      );
      return { rows: clash ? [{ id: clash.id }] : [], rowCount: clash ? 1 : 0 };
    }
    // Insert (enforces UNIQUE(location_id, calendar_id, starts_at) like Postgres).
    if (text.includes("INSERT INTO calendar.appointments")) {
      const [locationId, calendarId, contactId, startsAt, endsAt] = params as [
        string, string, string | null, string, string,
      ];
      const dup = [...this.appointments.values()].find(
        (r) => r.location_id === locationId && r.calendar_id === calendarId && r.starts_at === startsAt,
      );
      if (dup) {
        const err: any = new Error("duplicate key value violates unique constraint");
        err.code = "23505";
        throw err;
      }
      this.seq += 1;
      const row: Row = {
        id: `appt-${this.seq}`,
        location_id: locationId,
        calendar_id: calendarId,
        contact_id: contactId,
        starts_at: startsAt,
        ends_at: endsAt,
        status: "booked",
        created_at: this.now(),
      };
      this.appointments.set(row.id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    // Complete (UPDATE ... SET status = 'completed').
    if (text.includes("UPDATE calendar.appointments")) {
      const [id, locationId] = params as [string, string];
      const row = this.appointments.get(id);
      if (!row || row.location_id !== locationId) {
        return { rows: [], rowCount: 0 };
      }
      row.status = "completed";
      return { rows: [{ ...row }], rowCount: 1 };
    }
    // List, ordered by starts_at.
    if (text.includes("FROM calendar.appointments") && text.includes("ORDER BY starts_at")) {
      const [locationId] = params as [string];
      const rows = [...this.appointments.values()]
        .filter((r) => r.location_id === locationId)
        .sort((a, b) => (a.starts_at < b.starts_at ? -1 : 1));
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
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

describe("calendar-svc routes", () => {
  let pool: FakePool;
  let published: Array<{ subject: string; msg: NatsMessage }>;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    pool = new FakePool();
    published = [];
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

  async function buildApp(): Promise<FastifyInstance> {
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerCalendarRoutes(app, pool, async (subject, msg) => {
      published.push({ subject, msg });
    });
    return app;
  }

  function bookPayload(overrides: Record<string, unknown> = {}) {
    return {
      contactId: "contact-1",
      calendarId: "cal-1",
      startsAt: "2026-12-10T10:00:00.000Z",
      endsAt: "2026-12-10T11:00:00.000Z",
      ...overrides,
    };
  }

  const goodAuth = { authorization: "Bearer good-token" };

  it("201 create + appointment.booked published with the envelope", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload(),
      headers: goodAuth,
    });
    assert.equal(res.statusCode, 201);
    const appointment = JSON.parse(res.body).appointment;
    assert.equal(appointment.status, "booked");
    assert.equal(appointment.locationId, "loc_123");
    assert.equal(published.length, 1);
    assert.equal(published[0].subject, "appointment.booked");
    const msg = published[0].msg;
    assert.equal(msg.locationId, "loc_123");
    assert.equal(msg.appointmentId, appointment.id);
    assert.equal(msg.contactId, "contact-1");
    assert.equal(msg.calendarId, "cal-1");
    assert.equal(msg.startsAt, "2026-12-10T10:00:00.000Z");
    assert.equal(msg.endsAt, "2026-12-10T11:00:00.000Z");
    for (const field of ["eventId", "traceId", "at"]) {
      assert.equal(typeof msg[field], "string");
      assert.ok((msg[field] as string).length > 0);
    }
    await app.close();
  });

  it("overlapping booking for the same calendarId → 409; non-overlapping → 201", async () => {
    const app = await buildApp();
    const first = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload(),
      headers: goodAuth,
    });
    assert.equal(first.statusCode, 201);
    // Partial overlap (starts inside the first booking).
    const overlap = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload({ startsAt: "2026-12-10T10:30:00.000Z", endsAt: "2026-12-10T11:30:00.000Z" }),
      headers: goodAuth,
    });
    assert.equal(overlap.statusCode, 409);
    // Enclosing overlap.
    const enclosing = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload({ startsAt: "2026-12-10T09:00:00.000Z", endsAt: "2026-12-10T12:00:00.000Z" }),
      headers: goodAuth,
    });
    assert.equal(enclosing.statusCode, 409);
    // Back-to-back (endsAt == next startsAt) does NOT clash.
    const backToBack = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload({ startsAt: "2026-12-10T11:00:00.000Z", endsAt: "2026-12-10T12:00:00.000Z" }),
      headers: goodAuth,
    });
    assert.equal(backToBack.statusCode, 201);
    // Clearly separate slot.
    const later = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload({ startsAt: "2026-12-10T14:00:00.000Z", endsAt: "2026-12-10T15:00:00.000Z" }),
      headers: goodAuth,
    });
    assert.equal(later.statusCode, 201);
    assert.equal(pool.appointments.size, 3);
    await app.close();
  });

  it("same time range on a different calendarId → 201", async () => {
    const app = await buildApp();
    const first = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload(),
      headers: goodAuth,
    });
    assert.equal(first.statusCode, 201);
    const second = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload({ calendarId: "cal-2" }),
      headers: goodAuth,
    });
    assert.equal(second.statusCode, 201);
    await app.close();
  });

  it("same slot in another location does not clash", async () => {
    const app = await buildApp();
    const first = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload(),
      headers: goodAuth,
    });
    assert.equal(first.statusCode, 201);
    // Same calendar + slot, different location (other token = loc_456).
    const other = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_456/appointments",
      payload: bookPayload(),
      headers: { authorization: "Bearer other-token" },
    });
    assert.equal(other.statusCode, 201);
    await app.close();
  });

  it("complete → 200 + appointment.completed published; unknown id → 404", async () => {
    const app = await buildApp();
    const created = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload(),
      headers: goodAuth,
    });
    const id = JSON.parse(created.body).appointment.id as string;
    published.length = 0;
    const done = await app.inject({
      method: "POST",
      url: `/v1/locations/loc_123/appointments/${id}/complete`,
      headers: goodAuth,
    });
    assert.equal(done.statusCode, 200);
    assert.equal(JSON.parse(done.body).appointment.status, "completed");
    assert.equal(published.length, 1);
    assert.equal(published[0].subject, "appointment.completed");
    assert.equal(published[0].msg.appointmentId, id);
    assert.equal(published[0].msg.locationId, "loc_123");
    const missing = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments/nope/complete",
      headers: goodAuth,
    });
    assert.equal(missing.statusCode, 404);
    await app.close();
  });

  it("cross-location isolation: loc A appointments invisible in loc B", async () => {
    const app = await buildApp();
    await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload(),
      headers: goodAuth,
    });
    const mine = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/appointments",
      headers: goodAuth,
    });
    assert.equal(JSON.parse(mine.body).appointments.length, 1);
    const theirs = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_456/appointments",
      headers: { authorization: "Bearer other-token" },
    });
    assert.equal(JSON.parse(theirs.body).appointments.length, 0);
    // Completing loc A's appointment with loc B's token is a 403 (auth),
    // and with loc A's token but a foreign id is a 404 — never a leak.
    const crossComplete = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_456/appointments/appt-1/complete",
      headers: { authorization: "Bearer other-token" },
    });
    assert.equal(crossComplete.statusCode, 404);
    await app.close();
  });

  it("GET list is ordered by startsAt", async () => {
    const app = await buildApp();
    await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload({ startsAt: "2026-12-10T14:00:00.000Z", endsAt: "2026-12-10T15:00:00.000Z" }),
      headers: goodAuth,
    });
    await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/appointments",
      payload: bookPayload({ startsAt: "2026-12-10T09:00:00.000Z", endsAt: "2026-12-10T09:30:00.000Z" }),
      headers: goodAuth,
    });
    const res = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/appointments",
      headers: goodAuth,
    });
    const list = JSON.parse(res.body).appointments as Array<{ startsAt: string }>;
    assert.equal(list.length, 2);
    assert.ok(list[0].startsAt < list[1].startsAt);
    await app.close();
  });

  it("400 on endsAt <= startsAt, invalid dates, and missing fields", async () => {
    const app = await buildApp();
    for (const bad of [
      bookPayload({ startsAt: "2026-12-10T11:00:00.000Z", endsAt: "2026-12-10T10:00:00.000Z" }),
      bookPayload({ startsAt: "2026-12-10T10:00:00.000Z", endsAt: "2026-12-10T10:00:00.000Z" }),
      bookPayload({ startsAt: "not-a-date" }),
      bookPayload({ endsAt: "not-a-date" }),
      bookPayload({ calendarId: "" }),
      bookPayload({ contactId: "" }),
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/locations/loc_123/appointments",
        payload: bad,
        headers: goodAuth,
      });
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
    }
    assert.equal(pool.appointments.size, 0);
    await app.close();
  });

  it("no token is 401; other-location token is 403", async () => {
    const app = await buildApp();
    const noToken = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/appointments",
    });
    assert.equal(noToken.statusCode, 401);
    const wrongLocation = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/appointments",
      headers: { authorization: "Bearer other-token" },
    });
    assert.equal(wrongLocation.statusCode, 403);
    await app.close();
  });
});
