/**
 * billing-meter tests (in-VM, no Docker/Postgres needed).
 * FakePool mirrors the real SQL semantics (UNIQUE(ref_id, type) dedupe +
 * lazy wallet at 1000 minus consumed units) so the balance math is tested,
 * not just mocked away. Auth is stubbed via global fetch.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { errorHandler } from "@poc1/common";
import type { PoolClientLike, PoolLike } from "../src/store.ts";
import { registerBillingRoutes } from "../src/routes.ts";

type Row = Record<string, any>;

class FakePool implements PoolLike {
  wallets = new Map<string, number>();
  ledger = new Map<string, Row>();
  seq = 0;

  private now(): string {
    // Keep consecutive inserts distinct even when the test runs within one millisecond.
    return new Date(Date.UTC(2026, 0, 1) + this.seq).toISOString();
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number | null }> {
    if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK" || text.includes("SELECT 1")) {
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    }
    // Wallet lookup.
    if (text.includes("FROM billing.wallets")) {
      const [locationId] = params as [string];
      const balance = this.wallets.get(locationId);
      return {
        rows: balance === undefined ? [] : [{ location_id: locationId, balance }],
        rowCount: balance === undefined ? 0 : 1,
      };
    }
    // Ledger lookup by (ref_id, type) — the dedupe check.
    if (text.includes("FROM billing.ledger") && text.includes("ref_id = $1")) {
      const [refId, type] = params as [string, string];
      const row = this.ledger.get(`${refId}|${type}`);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    // Ledger insert (enforces UNIQUE(ref_id, type) like Postgres).
    if (text.includes("INSERT INTO billing.ledger")) {
      const [locationId, refId, type, units] = params as [string, string, string, number];
      if (this.ledger.has(`${refId}|${type}`)) {
        const err: any = new Error("duplicate key value violates unique constraint");
        err.code = "23505";
        throw err;
      }
      this.seq += 1;
      const row: Row = {
        id: `entry-${this.seq}`,
        location_id: locationId,
        ref_id: refId,
        type,
        units,
        created_at: this.now(),
      };
      this.ledger.set(`${refId}|${type}`, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    // Wallet upsert: new wallet starts at 1000 - units; existing loses units.
    if (text.includes("INSERT INTO billing.wallets")) {
      const [locationId, units] = params as [string, number];
      const balance = (this.wallets.get(locationId) ?? 1000) - units;
      // New wallet: 1000 - units. Existing: balance - units. Both are
      // (previous ?? 1000) - units, matching the real SQL.
      this.wallets.set(locationId, balance);
      return { rows: [{ balance }], rowCount: 1 };
    }
    // Ledger list, newest first (created_at DESC; seq order matches it here).
    if (text.includes("FROM billing.ledger") && text.includes("ORDER BY created_at DESC")) {
      const [locationId] = params as [string];
      const rows = [...this.ledger.values()]
        .filter((r) => r.location_id === locationId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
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

describe("billing-meter routes", () => {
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

  async function buildApp(): Promise<FastifyInstance> {
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    registerBillingRoutes(app, pool);
    return app;
  }

  const goodAuth = { authorization: "Bearer good-token" };

  function entryPayload(overrides: Record<string, unknown> = {}) {
    return { locationId: "loc_123", refId: "ref-1", type: "sms", units: 3, ...overrides };
  }

  async function postLedger(app: FastifyInstance, payload: Record<string, unknown>) {
    return app.inject({ method: "POST", url: "/internal/ledger", payload });
  }

  it("first ledger entry creates the wallet at 1000 - units (201)", async () => {
    const app = await buildApp();
    const res = await postLedger(app, entryPayload());
    assert.equal(res.statusCode, 201);
    assert.equal(JSON.parse(res.body).balance, 997);
    const wallet = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/wallet",
      headers: goodAuth,
    });
    assert.deepEqual(JSON.parse(wallet.body), { locationId: "loc_123", balance: 997 });
    await app.close();
  });

  it("wallet with no entries yet reports the starting balance of 1000", async () => {
    const app = await buildApp();
    const wallet = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/wallet",
      headers: goodAuth,
    });
    assert.equal(wallet.statusCode, 200);
    assert.deepEqual(JSON.parse(wallet.body), { locationId: "loc_123", balance: 1000 });
    await app.close();
  });

  it("replay of the same (refId, type) → 200 {deduped:true} and balance unchanged", async () => {
    const app = await buildApp();
    const first = await postLedger(app, entryPayload());
    assert.equal(first.statusCode, 201);
    const replay = await postLedger(app, entryPayload());
    assert.equal(replay.statusCode, 200);
    const body = JSON.parse(replay.body);
    assert.equal(body.deduped, true);
    assert.equal(body.balance, 997);
    assert.equal(body.entry.refId, "ref-1");
    // Same refId with a DIFFERENT type is a new entry, not a dedupe.
    const otherType = await postLedger(app, entryPayload({ type: "workflow", refId: "ref-1", units: 1 }));
    assert.equal(otherType.statusCode, 201);
    assert.equal(JSON.parse(otherType.body).balance, 996);
    // Same type with a different refId is also new.
    const otherRef = await postLedger(app, entryPayload({ refId: "ref-2", units: 2 }));
    assert.equal(otherRef.statusCode, 201);
    assert.equal(JSON.parse(otherRef.body).balance, 994);
    assert.equal(pool.ledger.size, 3);
    await app.close();
  });

  it("ledger GET lists entries location-scoped, newest first", async () => {
    const app = await buildApp();
    await postLedger(app, entryPayload({ refId: "ref-1", units: 3 }));
    await postLedger(app, entryPayload({ refId: "ref-2", units: 5 }));
    await postLedger(app, entryPayload({ locationId: "loc_456", refId: "ref-3", units: 7 }));
    const res = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/ledger",
      headers: goodAuth,
    });
    const entries = JSON.parse(res.body).entries as Array<{ refId: string }>;
    assert.equal(entries.length, 2);
    assert.equal(entries[0].refId, "ref-2"); // newest first
    assert.equal(entries[1].refId, "ref-1");
    const other = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_456/ledger",
      headers: { authorization: "Bearer other-token" },
    });
    assert.equal(JSON.parse(other.body).entries.length, 1);
    await app.close();
  });

  it("overage allowed: balance goes negative, still 201", async () => {
    const app = await buildApp();
    const res = await postLedger(app, entryPayload({ refId: "big-1", units: 1500 }));
    assert.equal(res.statusCode, 201);
    assert.equal(JSON.parse(res.body).balance, -500);
    const wallet = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/wallet",
      headers: goodAuth,
    });
    assert.equal(JSON.parse(wallet.body).balance, -500);
    // Further entries keep subtracting below zero.
    const more = await postLedger(app, entryPayload({ refId: "big-2", units: 10 }));
    assert.equal(more.statusCode, 201);
    assert.equal(JSON.parse(more.body).balance, -510);
    await app.close();
  });

  it("POST /internal/ledger validates input (400) and needs no auth", async () => {
    const app = await buildApp();
    for (const bad of [
      entryPayload({ locationId: "" }),
      entryPayload({ refId: "" }),
      entryPayload({ type: "" }),
      entryPayload({ units: -1 }),
      entryPayload({ units: 1.5 }),
      entryPayload({ units: "3" }),
      { locationId: "loc_123", refId: "r", type: "sms" },
    ]) {
      const res = await postLedger(app, bad);
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
    }
    assert.equal(pool.ledger.size, 0);
    await app.close();
  });

  it("wallet/ledger reads: no token is 401; other-location token is 403", async () => {
    const app = await buildApp();
    await postLedger(app, entryPayload());
    const noToken = await app.inject({ method: "GET", url: "/v1/locations/loc_123/wallet" });
    assert.equal(noToken.statusCode, 401);
    const wrongLocation = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/wallet",
      headers: { authorization: "Bearer other-token" },
    });
    assert.equal(wrongLocation.statusCode, 403);
    const wrongLedger = await app.inject({
      method: "GET",
      url: "/v1/locations/loc_123/ledger",
      headers: { authorization: "Bearer other-token" },
    });
    assert.equal(wrongLedger.statusCode, 403);
    await app.close();
  });
});
