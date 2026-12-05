/**
 * messaging-dispatcher unit tests (in-VM, no Docker/Redis/NATS/carrier).
 * Fakes: in-memory Redis (incl. SET NX + STOP keys), a NATS recorder,
 * a controllable carrier stub, and a stubbed contact lookup.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { errorHandler } from "@poc1/common";
import type { NatsMessage, RedisClientLike } from "@poc1/common";
import { createMessageHandler, subscribeMessageHandler, DURABLE_SEND_REQUESTED } from "../src/consumer.ts";
import { registerMessageRoutes } from "../src/routes.ts";
import { deliverMessage } from "../src/dispatcher.ts";
import type { DispatcherDeps, SendRequest } from "../src/dispatcher.ts";
import { PerLocationSemaphore } from "../src/semaphore.ts";
import type { ContactRef } from "../src/contact.ts";

class FakeRedis implements RedisClientLike {
  kv = new Map<string, string>();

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

  async zadd(_key: string, _score: number, _member: string): Promise<number> {
    return 1;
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

  async publish(subject: string, msg: NatsMessage): Promise<void> {
    this.publishes.push({ subject, msg });
  }

  async subscribe(
    subject: string,
    handler: (msg: NatsMessage) => Promise<void> | void,
    opts?: { durable?: string },
  ): Promise<void> {
    this.subscriptions.push({ subject, handler, opts });
  }

  published(subject: string): NatsMessage[] {
    return this.publishes.filter((p) => p.subject === subject).map((p) => p.msg);
  }
}

/** Deferred carrier call: the test decides when each /send resolves. */
interface DeferredCall {
  body: Record<string, unknown>;
  resolve: (value: { status: number; body: Record<string, unknown> }) => void;
}

class FakeCarrier {
  calls: Array<Record<string, unknown>> = [];
  deferred: DeferredCall[] = [];
  /** When set, every call resolves immediately with this outcome. */
  nextOutcome: { status: string; reason?: string } | null = null;
  /** Fail the first N calls with a 500, then succeed. */
  failFirst = 0;
  callsMade = 0;

  async handle(url: string, opts: any): Promise<any> {
    const body = JSON.parse(opts.body as string) as Record<string, unknown>;
    this.calls.push(body);
    this.callsMade += 1;
    if (this.failFirst > 0 && this.callsMade <= this.failFirst) {
      return { ok: false, status: 500, json: async () => ({}) };
    }
    if (this.nextOutcome) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ...this.nextOutcome }),
      };
    }
    return new Promise((resolve) => {
      this.deferred.push({
        body,
        resolve: (value) =>
          resolve({
            ok: value.status < 300,
            status: value.status,
            json: async () => value.body,
          }),
      });
    });
  }
}

let redis: FakeRedis;
let nats: FakeNats;
let carrier: FakeCarrier;
let billingCalls: Array<Record<string, unknown>>;
let contact: ContactRef | null;
let contactShouldThrow = false;
let semaphore: PerLocationSemaphore;
let originalFetch: typeof fetch;

function deps(extra: Partial<DispatcherDeps> = {}): DispatcherDeps {
  return {
    redis,
    publish: async (subject, msg) => {
      await nats.publish(subject, msg);
    },
    fetchContact: async (_locationId, _contactId) => {
      if (contactShouldThrow) {
        throw new Error("contact-crm down");
      }
      return contact;
    },
    carrierUrl: "http://carrier:3005",
    billingUrl: "http://billing:3007",
    fetchImpl: (async (url: any, opts: any) => {
      const urlString = String(url);
      if (urlString.includes("/send")) {
        return carrier.handle(urlString, opts);
      }
      if (urlString.includes("/internal/ledger")) {
        billingCalls.push(JSON.parse(opts.body as string));
        return { ok: true, status: 201, json: async () => ({}) };
      }
      throw new Error(`unexpected fetch: ${urlString}`);
    }) as unknown as typeof fetch,
    semaphore,
    sleep: async () => undefined,
    random: () => 0,
    ...extra,
  };
}

function sendReq(overrides: Partial<SendRequest> = {}): SendRequest {
  return {
    locationId: "loc_123",
    contactId: "contact-1",
    channel: "sms",
    body: "hello",
    idempotencyKey: "key-1",
    messageId: "msg-1",
    traceId: "trace-1",
    ...overrides,
  };
}

function stubVerifyFetch(): void {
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
  redis = new FakeRedis();
  nats = new FakeNats();
  carrier = new FakeCarrier();
  billingCalls = [];
  contact = {
    id: "contact-1",
    locationId: "loc_123",
    email: "a@example.com",
    phone: "+15550001111",
    name: "Asha",
  };
  contactShouldThrow = false;
  semaphore = new PerLocationSemaphore(5);
  stubVerifyFetch();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("deliverMessage — happy path", () => {
  it("delivers via the carrier, publishes message.delivered, and bills 1 unit", async () => {
    carrier.nextOutcome = { status: "delivered" };
    const outcome = await deliverMessage(deps(), sendReq());
    assert.equal(outcome, "delivered");
    assert.equal(carrier.calls.length, 1);
    assert.equal(carrier.calls[0].to, "+15550001111");
    assert.equal(carrier.calls[0].channel, "sms");
    assert.equal(carrier.calls[0].messageId, "msg-1");
    const delivered = nats.published("message.delivered");
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].messageId, "msg-1");
    assert.equal(delivered[0].status, "delivered");
    assert.equal(billingCalls.length, 1);
    assert.deepEqual(billingCalls[0], {
      locationId: "loc_123",
      refId: "msg-1",
      type: "sms",
      units: 1,
    });
  });

  it("email uses the contact email address, not the phone", async () => {
    carrier.nextOutcome = { status: "delivered" };
    await deliverMessage(deps(), sendReq({ channel: "email", messageId: "msg-2", idempotencyKey: "key-2" }));
    assert.equal(carrier.calls[0].to, "a@example.com");
    assert.equal(billingCalls[0].type, "email");
  });

  it("a billing failure is logged and does not block delivery", async () => {
    carrier.nextOutcome = { status: "delivered" };
    const billingDown = deps({
      fetchImpl: (async (url: any, opts: any) => {
        if (String(url).includes("/send")) {
          return carrier.handle(String(url), opts);
        }
        throw new Error("billing down");
      }) as unknown as typeof fetch,
    });
    assert.equal(await deliverMessage(billingDown, sendReq()), "delivered");
    assert.equal(nats.published("message.delivered").length, 1);
  });

  it("duplicate redelivery of the same idempotency key sends once", async () => {
    carrier.nextOutcome = { status: "delivered" };
    const d = deps();
    assert.equal(await deliverMessage(d, sendReq()), "delivered");
    assert.equal(await deliverMessage(d, sendReq()), "duplicate");
    assert.equal(carrier.calls.length, 1);
    assert.equal(nats.published("message.delivered").length, 1);
  });

  it("contact lookup failure falls back to a supplied to address", async () => {
    contactShouldThrow = true;
    carrier.nextOutcome = { status: "delivered" };
    const outcome = await deliverMessage(
      deps(),
      sendReq({ to: "+15550009999" }),
    );
    assert.equal(outcome, "delivered");
    assert.equal(carrier.calls[0].to, "+15550009999");
  });
});

describe("deliverMessage — STOP suppression", () => {
  it("suppressed recipient: message.failed with suppressed_stop, no carrier call, no DLQ", async () => {
    await redis.set("stop:loc_123:+15550001111", "1");
    carrier.nextOutcome = { status: "delivered" };
    const outcome = await deliverMessage(deps(), sendReq());
    assert.equal(outcome, "suppressed");
    assert.equal(carrier.calls.length, 0);
    assert.equal(nats.published("dlq.message").length, 0);
    const failed = nats.published("message.failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].reason, "suppressed_stop");
    assert.equal(failed[0].messageId, "msg-1");
  });

  it("STOP is per location: the same number in another location still sends", async () => {
    await redis.set("stop:loc_456:+15550001111", "1");
    carrier.nextOutcome = { status: "delivered" };
    assert.equal(await deliverMessage(deps(), sendReq()), "delivered");
    assert.equal(carrier.calls.length, 1);
  });
});

describe("deliverMessage — retries and DLQ", () => {
  it("carrier fails twice then succeeds: 3 calls, 1 delivered, no DLQ", async () => {
    carrier.failFirst = 2;
    carrier.nextOutcome = { status: "delivered" };
    assert.equal(await deliverMessage(deps(), sendReq()), "delivered");
    assert.equal(carrier.calls.length, 3);
    assert.equal(nats.published("message.delivered").length, 1);
    assert.equal(nats.published("dlq.message").length, 0);
  });

  it("carrier fails 3 attempts: dlq.message AND message.failed, no delivered", async () => {
    carrier.nextOutcome = { status: "failed", reason: "carrier down" };
    const outcome = await deliverMessage(deps(), sendReq());
    assert.equal(outcome, "failed");
    assert.equal(carrier.calls.length, 3);
    assert.equal(nats.published("dlq.message").length, 1);
    assert.equal(nats.published("message.failed").length, 1);
    assert.equal(nats.published("message.delivered").length, 0);
    assert.equal(billingCalls.length, 0);
  });

  it("contact lookup that never resolves: DLQ + failed after retries, no carrier call", async () => {
    contact = null;
    const outcome = await deliverMessage(deps(), sendReq());
    assert.equal(outcome, "failed");
    assert.equal(carrier.calls.length, 0);
    assert.equal(nats.published("dlq.message").length, 1);
    assert.equal(nats.published("message.failed")[0].reason, "contact_lookup_failed");
  });
});

describe("deliverMessage — per-tenant concurrency", () => {
  it("caps at 5 concurrent sends per location; another location still sends", async () => {
    const d = deps();
    const inFlight: Array<Promise<string>> = [];
    for (let i = 0; i < 6; i += 1) {
      inFlight.push(
        deliverMessage(d, sendReq({ messageId: `msg-a${i}`, idempotencyKey: `key-a${i}` })),
      );
    }
    const other = deliverMessage(
      d,
      sendReq({
        locationId: "loc_456",
        messageId: "msg-b0",
        idempotencyKey: "key-b0",
      }),
    );
    // Let every task reach the carrier (or the semaphore queue).
    await new Promise((r) => setTimeout(r, 50));
    // 5 for loc_123 are at the carrier, the 6th is queued; loc_456's is through.
    assert.equal(carrier.deferred.length, 6);
    assert.equal(carrier.calls.filter((c) => c.locationId === "loc_123").length, 5);
    assert.equal(carrier.calls.filter((c) => c.locationId === "loc_456").length, 1);
    assert.equal(semaphore.count("loc_123"), 5);
    assert.equal(semaphore.count("loc_456"), 1);
    // Release one loc_123 slot: the queued 6th send reaches the carrier.
    carrier.deferred[0].resolve({ status: 200, body: { status: "delivered" } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(carrier.calls.filter((c) => c.locationId === "loc_123").length, 6);
    // Drain the rest.
    for (const call of [...carrier.deferred]) {
      call.resolve({ status: 200, body: { status: "delivered" } });
    }
    const results = await Promise.all([...inFlight, other]);
    assert.ok(results.every((r) => r === "delivered"));
    assert.equal(nats.published("message.delivered").length, 7);
  });
});

describe("NATS consumer", () => {
  it("handles message.send.requested and subscribes with the service-specific durable", async () => {
    const handler = createMessageHandler(deps());
    await subscribeMessageHandler(nats, handler);
    assert.equal(nats.subscriptions.length, 1);
    assert.equal(nats.subscriptions[0].subject, "message.send.requested");
    assert.equal(nats.subscriptions[0].opts?.durable, "poc1-messaging-dispatcher-send-requested");
    assert.equal(DURABLE_SEND_REQUESTED, "poc1-messaging-dispatcher-send-requested");

    carrier.nextOutcome = { status: "delivered" };
    const outcome = await handler({
      eventId: "evt-1",
      locationId: "loc_123",
      traceId: "trace-1",
      at: new Date().toISOString(),
      messageId: "msg-9",
      contactId: "contact-1",
      channel: "sms",
      body: "hi",
      idempotencyKey: "key-9",
    });
    assert.equal(outcome, "delivered");
    assert.equal(carrier.calls.length, 1);
  });

  it("unusable events go to dlq.message and create nothing", async () => {
    const handler = createMessageHandler(deps());
    const outcome = await handler({
      eventId: "evt-1",
      locationId: "loc_123",
      traceId: "trace-1",
      at: new Date().toISOString(),
      messageId: "msg-9",
      contactId: "contact-1",
      channel: "smoke-signal",
      body: "hi",
      idempotencyKey: "key-9",
    });
    assert.equal(outcome, "failed");
    assert.equal(carrier.calls.length, 0);
    assert.equal(nats.published("dlq.message").length, 1);
  });
});

describe("HTTP routes", () => {
  async function buildApp() {
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerMessageRoutes(app, deps());
    return app;
  }

  it("POST returns 202 + messageId; replay returns the same messageId with no second send", async () => {
    carrier.nextOutcome = { status: "delivered" };
    const app = await buildApp();
    const first = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/messages",
      headers: { authorization: "Bearer good-token" },
      payload: { contactId: "contact-1", channel: "sms", body: "hello", idempotencyKey: "k1" },
    });
    assert.equal(first.statusCode, 202);
    const messageId = JSON.parse(first.body).messageId as string;
    assert.ok(messageId.length > 0);
    // Let the fire-and-forget send finish.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(carrier.calls.length, 1);

    const replay = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/messages",
      headers: { authorization: "Bearer good-token" },
      payload: { contactId: "contact-1", channel: "sms", body: "hello", idempotencyKey: "k1" },
    });
    assert.equal(replay.statusCode, 202);
    assert.equal(JSON.parse(replay.body).messageId, messageId);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(carrier.calls.length, 1);
    await app.close();
  });

  it("bad channel, empty body, missing contactId, missing idempotencyKey are 400", async () => {
    const app = await buildApp();
    const cases: unknown[] = [
      { contactId: "c", channel: "fax", body: "hi", idempotencyKey: "k" },
      { contactId: "c", channel: "sms", body: "  ", idempotencyKey: "k" },
      { contactId: "", channel: "sms", body: "hi", idempotencyKey: "k" },
      { contactId: "c", channel: "sms", body: "hi", idempotencyKey: "" },
      { contactId: "c", channel: "sms", body: "hi" },
    ];
    for (const payload of cases) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/locations/loc_123/messages",
        headers: { authorization: "Bearer good-token" },
        payload: payload as Record<string, unknown>,
      });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
    }
    await app.close();
  });

  it("no token is 401; other-location token is 403", async () => {
    const app = await buildApp();
    const noToken = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/messages",
      payload: { contactId: "c", channel: "sms", body: "hi", idempotencyKey: "k" },
    });
    assert.equal(noToken.statusCode, 401);
    const wrongLocation = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/messages",
      headers: { authorization: "Bearer other-token" },
      payload: { contactId: "c", channel: "sms", body: "hi", idempotencyKey: "k" },
    });
    assert.equal(wrongLocation.statusCode, 403);
    const badToken = await app.inject({
      method: "POST",
      url: "/v1/locations/loc_123/messages",
      headers: { authorization: "Bearer bad-token" },
      payload: { contactId: "c", channel: "sms", body: "hi", idempotencyKey: "k" },
    });
    assert.equal(badToken.statusCode, 401);
    await app.close();
  });
});
