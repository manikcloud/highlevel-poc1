import test from "node:test";
import assert from "node:assert/strict";
import { createLogger, ApiError, errorHandler, tokenBucket, checkIdempotency, storeIdempotency, verifyToken, requireLocation } from "../src/index.ts";
import { createNatsClient } from "../src/nats.ts";
import type { RedisClientLike } from "../src/redis.ts";

// ---------------------------------------------------------------------------
// In-memory Redis stand-in (get/set/incr/expire/zadd)
// ---------------------------------------------------------------------------
class FakeRedis implements RedisClientLike {
  store = new Map<string, string>();
  zsets = new Map<string, Map<string, number>>();

  async incr(key: string): Promise<number> {
    const next = (Number(this.store.get(key) ?? "0") || 0) + 1;
    this.store.set(key, String(next));
    return next;
  }

  async expire(_key: string, _seconds: number): Promise<number> {
    return 1;
  }

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string, ...args: (string | number)[]): Promise<string | null> {
    if (args.includes("NX") && this.store.has(key)) {
      return null;
    }
    this.store.set(key, value);
    return "OK";
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    let set = this.zsets.get(key);
    if (!set) {
      set = new Map();
      this.zsets.set(key, set);
    }
    const added = set.has(member) ? 0 : 1;
    set.set(member, score);
    return added;
  }
}

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------
test("logger emits one JSON line with ts/level/service/msg", () => {
  const chunks: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    const log = createLogger("lead-ingest");
    log.info("lead accepted", { locationId: "loc-1", traceId: "t-1" });
  } finally {
    process.stdout.write = orig;
  }
  assert.equal(chunks.length, 1);
  const line = JSON.parse(chunks[0] as string) as Record<string, unknown>;
  assert.equal(line.service, "lead-ingest");
  assert.equal(line.level, "info");
  assert.equal(line.msg, "lead accepted");
  assert.equal(line.locationId, "loc-1");
  assert.equal(line.traceId, "t-1");
  assert.equal(typeof line.ts, "string");
  assert.ok(!Number.isNaN(Date.parse(line.ts as string)));
});

// ---------------------------------------------------------------------------
// ApiError + errorHandler
// ---------------------------------------------------------------------------
test("ApiError carries status and message", () => {
  const err = new ApiError(403, "forbidden");
  assert.equal(err.status, 403);
  assert.equal(err.message, "forbidden");
  assert.ok(err instanceof Error);
});

test("errorHandler maps ApiError to {error, message} with its status", () => {
  let statusCode = 0;
  let payload: unknown;
  const reply = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    send(body: unknown) {
      payload = body;
      return this;
    },
  };
  errorHandler(new ApiError(429, "too many"), {} as never, reply as never);
  assert.equal(statusCode, 429);
  assert.deepEqual(payload, { error: "too_many_requests", message: "too many" });
});

test("errorHandler maps unknown errors to 500", () => {
  let statusCode = 0;
  let payload: unknown;
  const reply = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    send(body: unknown) {
      payload = body;
      return this;
    },
  };
  errorHandler(new Error("boom") as never, {} as never, reply as never);
  assert.equal(statusCode, 500);
  assert.deepEqual(payload, { error: "internal_error", message: "internal error" });
});

// ---------------------------------------------------------------------------
// tokenBucket
// ---------------------------------------------------------------------------
test("tokenBucket allows 100, denies the 101st, per location", async () => {
  const redis = new FakeRedis();
  let last = { allowed: true, remaining: 100 };
  for (let i = 1; i <= 101; i++) {
    last = await tokenBucket("loc-a", 100, 10, redis);
    if (i <= 100) {
      assert.equal(last.allowed, true, `request ${i} should be allowed`);
      assert.equal(last.remaining, 100 - i);
    }
  }
  assert.equal(last.allowed, false);
  assert.equal(last.remaining, 0);
});

test("tokenBucket buckets are separate per location", async () => {
  const redis = new FakeRedis();
  for (let i = 0; i < 100; i++) {
    await tokenBucket("loc-noisy", 100, 10, redis);
  }
  const noisy = await tokenBucket("loc-noisy", 100, 10, redis);
  assert.equal(noisy.allowed, false);
  const quiet = await tokenBucket("loc-quiet", 100, 10, redis);
  assert.equal(quiet.allowed, true);
  assert.equal(quiet.remaining, 99);
});

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------
test("idempotency store/check round-trip; second store is a no-op", async () => {
  const redis = new FakeRedis();
  assert.equal(await checkIdempotency("loc-1", "k1", redis), null);
  assert.equal(await storeIdempotency("loc-1", "k1", '{"contactId":"c1"}', redis), true);
  assert.equal(await checkIdempotency("loc-1", "k1", redis), '{"contactId":"c1"}');
  assert.equal(await storeIdempotency("loc-1", "k1", '{"contactId":"c2"}', redis), false);
  assert.equal(await checkIdempotency("loc-1", "k1", redis), '{"contactId":"c1"}');
  // Same key, different location: independent.
  assert.equal(await checkIdempotency("loc-2", "k1", redis), null);
});

// ---------------------------------------------------------------------------
// NATS (fake JetStream client)
// ---------------------------------------------------------------------------
interface FakeMsg {
  data: Uint8Array;
  acked: boolean;
  nacked: boolean;
  ack(): void;
  nak(): void;
}

function makeFakeMsg(data: Uint8Array): FakeMsg {
  return {
    data,
    acked: false,
    nacked: false,
    ack() {
      this.acked = true;
    },
    nak() {
      this.nacked = true;
    },
  };
}

test("nats publish enforces eventId/locationId/traceId/at", async () => {
  const published: Array<{ subject: string; data: Uint8Array }> = [];
  const fakeJs = {
    async publish(subject: string, data: Uint8Array) {
      published.push({ subject, data });
    },
    subscribe() {
      throw new Error("not used");
    },
  };
  const client = createNatsClient(fakeJs as never);
  const base = { eventId: "e1", locationId: "loc-1", traceId: "t1", at: new Date().toISOString() };
  await client.publish("lead.created", { ...base, email: "a@b.c" });
  assert.equal(published.length, 1);
  const decoded = JSON.parse(new TextDecoder().decode(published[0]?.data as Uint8Array)) as Record<string, unknown>;
  assert.equal(decoded.eventId, "e1");
  assert.equal(decoded.locationId, "loc-1");

  for (const missing of ["eventId", "locationId", "traceId", "at"] as const) {
    const bad = { ...base };
    delete (bad as Record<string, unknown>)[missing];
    await assert.rejects(() => client.publish("lead.created", bad as never), /missing required field/);
  }
  assert.equal(published.length, 1, "no invalid message was published");
});

test("nats subscribe dispatches and acks on success, nacks on handler error", async () => {
  const queue: FakeMsg[] = [];
  const waiters: Array<(m: FakeMsg) => void> = [];
  function dispatch(m: FakeMsg): void {
    const waiter = waiters.shift();
    if (waiter) {
      waiter(m);
    } else {
      queue.push(m);
    }
  }
  const fakeJs = {
    async publish() {},
    async subscribe(_subject: string, _opts: unknown) {
      return {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            const next = queue.shift() ?? (await new Promise<FakeMsg>((resolve) => waiters.push(resolve)));
            yield next;
          }
        },
      };
    },
  };
  const client = createNatsClient(fakeJs as never);
  const received: unknown[] = [];
  await client.subscribe("lead.created", async (msg) => {
    received.push(msg);
    if ((msg as Record<string, unknown>).fail) {
      throw new Error("handler boom");
    }
  });

  const enc = new TextEncoder();
  const okMsg = makeFakeMsg(enc.encode(JSON.stringify({ eventId: "e1", locationId: "loc-1", traceId: "t1", at: "x" })));
  const badMsg = makeFakeMsg(enc.encode(JSON.stringify({ eventId: "e2", locationId: "loc-1", traceId: "t2", at: "x", fail: true })));
  dispatch(okMsg);
  dispatch(badMsg);
  // Give the async consumer loop turns to run.
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(received.length, 2);
  assert.equal(okMsg.acked, true);
  assert.equal(badMsg.nacked, true);
});

// ---------------------------------------------------------------------------
// verifyToken / requireLocation (stubbed fetch)
// ---------------------------------------------------------------------------
function stubFetch(handler: (url: string, init: unknown) => Response | Promise<Response>): () => void {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: unknown) => handler(String(url), init)) as typeof fetch;
  return () => {
    globalThis.fetch = orig;
  };
}

test("verifyToken returns payload on 200, throws ApiError(401) on any non-200", async () => {
  process.env.CONTROL_API_URL = "http://control-api:3000";
  const restore = stubFetch(async (url) => {
    assert.ok(url.endsWith("/internal/verify"));
    return new Response(JSON.stringify({ type: "location", agencyId: "ag-1", locationId: "loc-1" }), { status: 200 });
  });
  try {
    const ok = await verifyToken("good-token");
    assert.deepEqual(ok, { type: "location", agencyId: "ag-1", locationId: "loc-1" });
  } finally {
    restore();
  }

  const restore401 = stubFetch(async () => new Response("no", { status: 401 }));
  try {
    await assert.rejects(() => verifyToken("bad-token"), (e: unknown) => e instanceof ApiError && e.status === 401);
  } finally {
    restore401();
  }

  const restore500 = stubFetch(async () => new Response("err", { status: 500 }));
  try {
    await assert.rejects(() => verifyToken("tok"), (e: unknown) => e instanceof ApiError && e.status === 401);
  } finally {
    restore500();
  }
});

test("requireLocation: 401 missing/bad token, 403 wrong location or company token, ok on match", async () => {
  process.env.CONTROL_API_URL = "http://control-api:3000";
  const restore = stubFetch(async (_url, init) => {
    const body = JSON.parse((init as { body: string }).body) as { token: string };
    if (body.token === "tok-loc-1") {
      return new Response(JSON.stringify({ type: "location", agencyId: "ag-1", locationId: "loc-1" }), { status: 200 });
    }
    if (body.token === "tok-loc-2") {
      return new Response(JSON.stringify({ type: "location", agencyId: "ag-1", locationId: "loc-2" }), { status: 200 });
    }
    if (body.token === "tok-company") {
      return new Response(JSON.stringify({ type: "company", agencyId: "ag-1" }), { status: 200 });
    }
    return new Response("no", { status: 401 });
  });
  try {
    // Missing header -> 401
    await assert.rejects(
      () => requireLocation({ headers: {} }, "loc-1"),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );
    // Non-Bearer header -> 401
    await assert.rejects(
      () => requireLocation({ headers: { authorization: "Basic abc" } }, "loc-1"),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );
    // Bad token -> 401
    await assert.rejects(
      () => requireLocation({ headers: { authorization: "Bearer nope" } }, "loc-1"),
      (e: unknown) => e instanceof ApiError && e.status === 401,
    );
    // Token for another location -> 403
    await assert.rejects(
      () => requireLocation({ headers: { authorization: "Bearer tok-loc-2" } }, "loc-1"),
      (e: unknown) => e instanceof ApiError && e.status === 403,
    );
    // Company token (no locationId) -> 403 on a location-scoped route
    await assert.rejects(
      () => requireLocation({ headers: { authorization: "Bearer tok-company" } }, "loc-1"),
      (e: unknown) => e instanceof ApiError && e.status === 403,
    );
    // Matching location token -> ok
    const verified = await requireLocation({ headers: { authorization: "Bearer tok-loc-1" } }, "loc-1");
    assert.equal(verified.locationId, "loc-1");
    assert.equal(verified.agencyId, "ag-1");
  } finally {
    restore();
  }
});
