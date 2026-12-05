/**
 * lead-ingest tests (in-VM, no Docker/Redis/NATS needed).
 * FakeRedis mirrors exactly the ops common's tokenBucket /
 * checkIdempotency / storeIdempotency use (incr, expire, get, set EX NX).
 * FakeNats implements the NatsClient surface the route publishes through.
 * NOTE: common does not export createNatsClient, so the route's publish
 * cannot be wrapped through it in-test; JetStream backing is verified by
 * inspection of connectNats() (nc.jetstream() + js.publish in
 * packages/common/src/nats.ts) — see the "JetStream" test below, which
 * asserts the publish goes through the injected NATS client (the route's
 * only publish path) on subject lead.created.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { errorHandler, registerHealthRoutes } from "@poc1/common";
import type { NatsClient, NatsMessage, RedisClientLike } from "@poc1/common";
import { createLeadId, normalizeLeadBody, registerLeadRoutes } from "../src/routes.ts";

interface StoredValue {
  value: string;
  expiresAt: number | null;
}

class FakeRedis implements RedisClientLike {
  store = new Map<string, StoredValue>();

  private read(key: string): string | null {
    const entry = this.store.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async incr(key: string): Promise<number> {
    const next = (Number(this.read(key) ?? "0") || 0) + 1;
    const prev = this.store.get(key);
    this.store.set(key, { value: String(next), expiresAt: prev?.expiresAt ?? null });
    return next;
  }

  async expire(key: string, seconds: number): Promise<number> {
    const entry = this.store.get(key);
    if (!entry) {
      return 0;
    }
    entry.expiresAt = Date.now() + seconds * 1000;
    return 1;
  }

  async get(key: string): Promise<string | null> {
    return this.read(key);
  }

  async set(key: string, value: string, ...args: (string | number)[]): Promise<string | null> {
    const nx = args.includes("NX");
    if (nx && this.read(key) !== null) {
      return null;
    }
    let expiresAt: number | null = null;
    const exIndex = args.indexOf("EX");
    if (exIndex !== -1 && typeof args[exIndex + 1] === "number") {
      expiresAt = Date.now() + (args[exIndex + 1] as number) * 1000;
    }
    this.store.set(key, { value, expiresAt });
    return "OK";
  }

  async zadd(_key: string, _score: number, _member: string): Promise<number> {
    return 0;
  }
}

/** Records every publish the route makes (subject + message object). */
class FakeNats implements NatsClient {
  published: Array<{ subject: string; msg: NatsMessage }> = [];

  async publish(subject: string, msg: NatsMessage): Promise<void> {
    this.published.push({ subject, msg });
  }

  async subscribe(): Promise<void> {
    return;
  }

  async close(): Promise<void> {
    return;
  }
}

const LOCATION = "loc_123";
const OTHER_LOCATION = "loc_456";

function buildApp() {
  const redis = new FakeRedis();
  const nats = new FakeNats();
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  registerHealthRoutes(app, {
    redis: async () => {
      await redis.get("readyz:ping");
      return true;
    },
    nats: async () => true,
  });
  registerLeadRoutes(app, { redis, nats });
  return { app, redis, nats };
}

function stubFetch() {
  process.env.CONTROL_API_URL = "http://control-api:3000";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, opts: unknown) => {
    const body = JSON.parse(
      (opts as { body: string }).body,
    ) as { token: string };
    if (body.token === "good-token") {
      return {
        status: 200,
        json: async () => ({ type: "location", agencyId: "ag1", locationId: LOCATION }),
      };
    }
    if (body.token === "other-token") {
      return {
        status: 200,
        json: async () => ({ type: "location", agencyId: "ag1", locationId: OTHER_LOCATION }),
      };
    }
    return { status: 401, json: async () => ({}) };
  }) as unknown as typeof fetch;
  return originalFetch;
}

function postLead(
  app: ReturnType<typeof buildApp>["app"],
  overrides: Record<string, unknown> = {},
) {
  const { locationId = LOCATION, token = "good-token", headers = {}, body = {} } = overrides as {
    locationId?: string;
    token?: string | null;
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
  };
  const requestHeaders: Record<string, string> = { ...headers };
  if (token) {
    requestHeaders.authorization = `Bearer ${token}`;
  }
  return app.inject({
    method: "POST",
    url: `/v1/locations/${locationId}/leads`,
    headers: requestHeaders,
    payload: { email: "a@example.com", phone: "+15550001111", name: "Asha", ...body },
  });
}

describe("normalizeLeadBody", () => {
  it("trims fields and lowercases email", () => {
    const lead = normalizeLeadBody({
      email: "  Mixed@Example.COM ",
      phone: " +15550001111 ",
      name: " Asha ",
      source: " form ",
    });
    assert.equal(lead.email, "mixed@example.com");
    assert.equal(lead.phone, "+15550001111");
    assert.equal(lead.name, "Asha");
    assert.equal(lead.source, "form");
  });

  it("accepts email-only and phone-only bodies", () => {
    assert.equal(normalizeLeadBody({ email: "a@example.com" }).phone, null);
    assert.equal(normalizeLeadBody({ phone: "+15550001111" }).email, null);
  });

  it("rejects no email AND no phone", () => {
    assert.throws(() => normalizeLeadBody({ name: "Asha" }), (err: unknown) => {
      return err instanceof Error && (err as { status?: number }).status === 400;
    });
    assert.throws(() => normalizeLeadBody({}), (err: unknown) => {
      return err instanceof Error && (err as { status?: number }).status === 400;
    });
    assert.throws(() => normalizeLeadBody({ email: "  ", phone: "" }), (err: unknown) => {
      return err instanceof Error && (err as { status?: number }).status === 400;
    });
  });

  it("rejects an email without '@'", () => {
    assert.throws(() => normalizeLeadBody({ email: "not-an-email" }), (err: unknown) => {
      return err instanceof Error && (err as { status?: number }).status === 400;
    });
  });

  it("rejects non-object bodies and non-string fields", () => {
    assert.throws(() => normalizeLeadBody(null), (err: unknown) => {
      return err instanceof Error && (err as { status?: number }).status === 400;
    });
    assert.throws(() => normalizeLeadBody([1, 2]), (err: unknown) => {
      return err instanceof Error && (err as { status?: number }).status === 400;
    });
    assert.throws(() => normalizeLeadBody({ email: 42 }), (err: unknown) => {
      return err instanceof Error && (err as { status?: number }).status === 400;
    });
  });
});

describe("createLeadId", () => {
  it("matches lead_<timestamp-digits> with a random suffix", () => {
    const id = createLeadId();
    assert.match(id, /^lead_\d{13}[a-z0-9]+$/);
  });

  it("is unique across rapid successive calls", () => {
    const ids = new Set(Array.from({ length: 100 }, () => createLeadId()));
    assert.equal(ids.size, 100);
  });
});

describe("POST /v1/locations/:locationId/leads", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = stubFetch();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("201 with leadId shape + status received, and publishes lead.created", async () => {
    const { app, nats } = buildApp();
    const res = await postLead(app);
    assert.equal(res.statusCode, 201);
    const body = JSON.parse(res.body) as { leadId: string; status: string };
    assert.match(body.leadId, /^lead_\d{13}[a-z0-9]+$/);
    assert.equal(body.status, "received");
    assert.equal(nats.published.length, 1);
    assert.equal(nats.published[0].subject, "lead.created");
    await app.close();
  });

  it("published envelope carries eventId/locationId/traceId/at + lead fields", async () => {
    const { app, nats } = buildApp();
    const res = await postLead(app, { body: { source: "form" } });
    const { leadId } = JSON.parse(res.body) as { leadId: string };
    const [published] = nats.published;
    assert.equal(published.subject, "lead.created");
    assert.equal(typeof published.msg.eventId, "string");
    assert.ok(published.msg.eventId.length > 0);
    assert.equal(published.msg.locationId, LOCATION);
    assert.equal(typeof published.msg.traceId, "string");
    assert.ok(published.msg.traceId.length > 0);
    assert.equal(typeof published.msg.at, "string");
    assert.ok(!Number.isNaN(Date.parse(published.msg.at)));
    assert.equal(published.msg.leadId, leadId);
    assert.equal(published.msg.email, "a@example.com");
    assert.equal(published.msg.phone, "+15550001111");
    assert.equal(published.msg.name, "Asha");
    assert.equal(published.msg.source, "form");
    await app.close();
  });

  it("each request gets its own traceId", async () => {
    const { app, nats } = buildApp();
    await postLead(app);
    await postLead(app);
    const [first, second] = nats.published;
    assert.notEqual(first.msg.traceId, second.msg.traceId);
    await app.close();
  });

  it("publish goes through the injected NATS client on lead.created (JetStream-backed in prod via connectNats)", async () => {
    // connectNats() (packages/common/src/nats.ts) builds the client from
    // nc.jetstream() and publish() calls js.publish — i.e. JetStream, not
    // core NATS. The route's only publish path is the injected NatsClient,
    // so a publish recorded here is a publish through that client.
    const { app, nats } = buildApp();
    await postLead(app);
    assert.equal(nats.published.length, 1);
    assert.equal(nats.published[0].subject, "lead.created");
    assert.equal(nats.published[0].msg.locationId, LOCATION);
    await app.close();
  });

  it("429 on the 101st request in a window; first 100 succeed", async () => {
    const { app, nats } = buildApp();
    let lastStatus = 0;
    for (let i = 0; i < 101; i++) {
      const res = await postLead(app);
      lastStatus = res.statusCode;
      if (i < 100) {
        assert.equal(res.statusCode, 201, `request ${i + 1} should succeed`);
      }
    }
    assert.equal(lastStatus, 429);
    const over = await postLead(app);
    assert.equal(over.statusCode, 429);
    assert.equal(JSON.parse(over.body).error, "too_many_requests");
    assert.equal(nats.published.length, 100);
    await app.close();
  });

  it("buckets are per-location: a throttled location does not block another", async () => {
    const { app } = buildApp();
    for (let i = 0; i < 100; i++) {
      assert.equal((await postLead(app)).statusCode, 201);
    }
    assert.equal((await postLead(app)).statusCode, 429);
    const other = await postLead(app, { locationId: OTHER_LOCATION, token: "other-token" });
    assert.equal(other.statusCode, 201);
    await app.close();
  });

  it("same idempotency key replayed 5x returns the SAME leadId, publishes ONCE", async () => {
    const { app, nats } = buildApp();
    const bodies: Array<{ leadId: string; status: string }> = [];
    for (let i = 0; i < 5; i++) {
      const res = await postLead(app, { headers: { "idempotency-key": "key-1" } });
      assert.equal(res.statusCode, 201);
      bodies.push(JSON.parse(res.body) as { leadId: string; status: string });
    }
    assert.ok(bodies.every((b) => b.leadId === bodies[0].leadId));
    assert.ok(bodies.every((b) => b.status === "received"));
    assert.equal(nats.published.length, 1);
    await app.close();
  });

  it("idempotency key from the body works the same as the header", async () => {
    const { app, nats } = buildApp();
    const first = await postLead(app, { body: { idempotencyKey: "body-key" } });
    const second = await postLead(app, { body: { idempotencyKey: "body-key" } });
    assert.equal(JSON.parse(first.body).leadId, JSON.parse(second.body).leadId);
    assert.equal(nats.published.length, 1);
    await app.close();
  });

  it("idempotency keys are scoped per location", async () => {
    const { app, nats } = buildApp();
    const a = await postLead(app, { headers: { "idempotency-key": "shared-key" } });
    const b = await postLead(app, {
      locationId: OTHER_LOCATION,
      token: "other-token",
      headers: { "idempotency-key": "shared-key" },
    });
    assert.notEqual(JSON.parse(a.body).leadId, JSON.parse(b.body).leadId);
    assert.equal(nats.published.length, 2);
    await app.close();
  });

  it("400 when neither email nor phone is supplied", async () => {
    const { app, nats } = buildApp();
    const res = await postLead(app, { body: { email: "", phone: "" } });
    assert.equal(res.statusCode, 400);
    assert.equal(nats.published.length, 0);
    await app.close();
  });

  it("400 for a bad email; nothing published", async () => {
    const { app, nats } = buildApp();
    const res = await postLead(app, { body: { email: "not-an-email", phone: "" } });
    assert.equal(res.statusCode, 400);
    assert.equal(nats.published.length, 0);
    await app.close();
  });

  it("401 with no token and with a bad token; nothing published", async () => {
    const { app, nats } = buildApp();
    const noToken = await postLead(app, { token: null });
    assert.equal(noToken.statusCode, 401);
    const badToken = await postLead(app, { token: "bad-token" });
    assert.equal(badToken.statusCode, 401);
    assert.equal(nats.published.length, 0);
    await app.close();
  });

  it("403 for a token belonging to another location; nothing published", async () => {
    const { app, nats } = buildApp();
    const res = await postLead(app, { token: "other-token" });
    assert.equal(res.statusCode, 403);
    assert.equal(nats.published.length, 0);
    await app.close();
  });

  it("401/403 responses do not consume the rate-limit bucket", async () => {
    const { app } = buildApp();
    await postLead(app, { token: null });
    await postLead(app, { token: "other-token" });
    for (let i = 0; i < 100; i++) {
      assert.equal((await postLead(app)).statusCode, 201, `request ${i + 1} should succeed`);
    }
    assert.equal((await postLead(app)).statusCode, 429);
    await app.close();
  });
});

describe("health routes", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = stubFetch();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("/healthz 200, /readyz 200 when redis + nats are up, /metrics is text", async () => {
    const { app } = buildApp();
    const health = await app.inject({ method: "GET", url: "/healthz" });
    assert.equal(health.statusCode, 200);
    assert.equal(JSON.parse(health.body).status, "ok");
    const ready = await app.inject({ method: "GET", url: "/readyz" });
    assert.equal(ready.statusCode, 200);
    assert.equal(JSON.parse(ready.body).status, "ready");
    const metrics = await app.inject({ method: "GET", url: "/metrics" });
    assert.equal(metrics.statusCode, 200);
    assert.match(String(metrics.headers["content-type"] ?? ""), /text\/plain/);
    await app.close();
  });

  it("/readyz is 503 when the redis check fails", async () => {
    const redis = new FakeRedis();
    const nats = new FakeNats();
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerHealthRoutes(app, {
      redis: async () => false,
      nats: async () => true,
    });
    registerLeadRoutes(app, { redis, nats });
    const ready = await app.inject({ method: "GET", url: "/readyz" });
    assert.equal(ready.statusCode, 503);
    assert.deepEqual(JSON.parse(ready.body).failed, ["redis"]);
    await app.close();
  });
});
