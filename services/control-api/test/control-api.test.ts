/**
 * control-api unit tests (in-VM, no Docker/Postgres needed).
 * FakePool mirrors the real SQL semantics for control.agencies,
 * control.locations and control.location_tokens, so the mint / verify /
 * rotate / cross-agency logic is tested, not just mocked away.
 *
 * Company tokens ARE stored as rows (location_id NULL, migration 001)
 * and verify by the same sha256(jti) lookup as location tokens, so an
 * unknown-jti or revoked company token is 401.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { errorHandler, registerHealthRoutes } from "@poc1/common";
import type { PoolClientLike, PoolLike } from "../src/store.ts";
import { revokeTokenByHash } from "../src/store.ts";
import { registerControlRoutes } from "../src/routes.ts";
import { mintToken, sha256Hex, verifyTokenSignature } from "../src/tokens.ts";

const SECRET = "test-secret-123";

type Row = Record<string, any>;

class FakePool implements PoolLike {
  agencies = new Map<string, Row>();
  locations = new Map<string, Row>();
  tokens: Row[] = [];
  seq = 0;

  private now(): string {
    return new Date().toISOString();
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number | null }> {
    if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK" || text.includes("SELECT 1")) {
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO control.agencies")) {
      const [id, name] = params as [string, string];
      const row = { id, name, created_at: this.now() };
      this.agencies.set(id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.includes("FROM control.agencies")) {
      const [id] = params as [string];
      const row = this.agencies.get(id);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("INSERT INTO control.locations")) {
      const [id, agencyId, name] = params as [string, string, string];
      const row = { id, agency_id: agencyId, name, created_at: this.now() };
      this.locations.set(id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.includes("FROM control.locations")) {
      const [id] = params as [string];
      const row = this.locations.get(id);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("INSERT INTO control.location_tokens")) {
      // location_id is NULL for company-token rows (migration 001).
      const [locationId, tokenHash, jti, type] = params as [string | null, string, string, string];
      this.seq += 1;
      const row = {
        id: `tok-${this.seq}`,
        location_id: locationId,
        token_hash: tokenHash,
        jti,
        type,
        revoked_at: null,
        created_at: this.now(),
      };
      this.tokens.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.includes("FROM control.location_tokens")) {
      const [tokenHash] = params as [string];
      const row = this.tokens.find((t) => t.token_hash === tokenHash);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("UPDATE control.location_tokens")) {
      if (text.includes("token_hash = $1")) {
        // revokeTokenByHash: revoke one row by token_hash.
        const [tokenHash] = params as [string];
        const row = this.tokens.find((t) => t.token_hash === tokenHash);
        if (row && row.revoked_at === null) {
          row.revoked_at = this.now();
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      // revokeLocationTokens: revoke live location tokens for one location.
      const [locationId] = params as [string];
      let count = 0;
      for (const row of this.tokens) {
        if (row.location_id === locationId && row.type === "location" && row.revoked_at === null) {
          row.revoked_at = this.now();
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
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

describe("control-api routes", () => {
  let pool: FakePool;

  beforeEach(() => {
    pool = new FakePool();
  });

  function app() {
    const fastify = Fastify();
    fastify.setErrorHandler(errorHandler);
    registerHealthRoutes(fastify, {
      postgres: async () => {
        await pool.query("SELECT 1");
        return true;
      },
    });
    registerControlRoutes(fastify, pool, { tokenSecret: SECRET });
    return fastify;
  }

  async function createAgency(fastify: ReturnType<typeof app>, name = "Acme") {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/agencies",
      payload: { name },
    });
    assert.equal(res.statusCode, 201, res.body);
    return JSON.parse(res.body) as { agencyId: string; name: string; companyToken: string };
  }

  async function createLocation(
    fastify: ReturnType<typeof app>,
    agencyId: string,
    name = "Downtown",
  ) {
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/locations",
      payload: { agencyId, name },
    });
    assert.equal(res.statusCode, 201, res.body);
    return JSON.parse(res.body) as { locationId: string; agencyId: string; name: string };
  }

  async function mintLocationToken(
    fastify: ReturnType<typeof app>,
    locationId: string,
    companyToken: string,
  ) {
    const res = await fastify.inject({
      method: "POST",
      url: `/v1/locations/${locationId}/tokens`,
      headers: { authorization: `Bearer ${companyToken}` },
    });
    assert.equal(res.statusCode, 201, res.body);
    return JSON.parse(res.body) as { token: string; type: string };
  }

  async function verify(fastify: ReturnType<typeof app>, token: string) {
    return fastify.inject({
      method: "POST",
      url: "/internal/verify",
      payload: { token },
    });
  }

  it("create agency returns 201 with a company token whose payload round-trips", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    assert.match(agency.agencyId, /^ag_[0-9a-f]{12}$/);
    assert.equal(agency.name, "Acme");
    const payload = verifyTokenSignature(agency.companyToken, SECRET);
    assert.ok(payload);
    assert.equal(payload.type, "company");
    assert.equal(payload.agencyId, agency.agencyId);
    assert.equal(payload.locationId, undefined);
    assert.ok(payload.jti.length > 0);
    await fastify.close();
  });

  it("create agency without a name is 400", async () => {
    const fastify = app();
    const res = await fastify.inject({ method: "POST", url: "/v1/agencies", payload: {} });
    assert.equal(res.statusCode, 400);
    await fastify.close();
  });

  it("create location under the agency returns 201; unknown agency is 404", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    const location = await createLocation(fastify, agency.agencyId);
    assert.match(location.locationId, /^loc_[0-9a-f]{12}$/);
    assert.equal(location.agencyId, agency.agencyId);
    const missing = await fastify.inject({
      method: "POST",
      url: "/v1/locations",
      payload: { agencyId: "ag_doesnotexist", name: "Nowhere" },
    });
    assert.equal(missing.statusCode, 404);
    await fastify.close();
  });

  it("full flow: mint location token, verify accepts it with type/locationId/agencyId", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    const location = await createLocation(fastify, agency.agencyId);
    const minted = await mintLocationToken(fastify, location.locationId, agency.companyToken);
    assert.equal(minted.type, "location");
    assert.ok(minted.token.length > 0);

    const res = await verify(fastify, minted.token);
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body) as { type: string; agencyId: string; locationId: string };
    assert.equal(body.type, "location");
    assert.equal(body.agencyId, agency.agencyId);
    assert.equal(body.locationId, location.locationId);

    // The token payload itself round-trips the same fields.
    const payload = verifyTokenSignature(minted.token, SECRET);
    assert.ok(payload);
    assert.equal(payload.type, "location");
    assert.equal(payload.agencyId, agency.agencyId);
    assert.equal(payload.locationId, location.locationId);
    assert.equal(typeof payload.jti, "string");
    assert.ok(payload.jti.length > 0);
    await fastify.close();
  });

  it("verify accepts the company token with type company and locationId null", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    const res = await verify(fastify, agency.companyToken);
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body) as { type: string; agencyId: string; locationId: string | null };
    assert.equal(body.type, "company");
    assert.equal(body.agencyId, agency.agencyId);
    assert.equal(body.locationId, null);
    await fastify.close();
  });

  it("company token is stored: unknown-jti company token (same agency, valid signature) is 401", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    // The real company token verifies: its row was stored at creation.
    assert.equal((await verify(fastify, agency.companyToken)).statusCode, 200);
    // Same agency, correct secret, but the jti was never stored.
    const forged = mintToken(SECRET, { type: "company", agencyId: agency.agencyId });
    assert.equal((await verify(fastify, forged.token)).statusCode, 401);
    // A forged company token also cannot mint location tokens.
    const location = await createLocation(fastify, agency.agencyId);
    const mintRes = await fastify.inject({
      method: "POST",
      url: `/v1/locations/${location.locationId}/tokens`,
      headers: { authorization: `Bearer ${forged.token}` },
    });
    assert.equal(mintRes.statusCode, 401);
    await fastify.close();
  });

  it("revoked company token is 401 (verify and mint)", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    assert.equal((await verify(fastify, agency.companyToken)).statusCode, 200);
    const payload = verifyTokenSignature(agency.companyToken, SECRET);
    assert.ok(payload);
    // No revoke endpoint exists: revoke the stored row directly via the store.
    const revoked = await revokeTokenByHash(pool, sha256Hex(payload.jti));
    assert.equal(revoked, true);
    assert.equal((await verify(fastify, agency.companyToken)).statusCode, 401);
    const location = await createLocation(fastify, agency.agencyId);
    const mintRes = await fastify.inject({
      method: "POST",
      url: `/v1/locations/${location.locationId}/tokens`,
      headers: { authorization: `Bearer ${agency.companyToken}` },
    });
    assert.equal(mintRes.statusCode, 401);
    await fastify.close();
  });

  it("verify rejects a bad signature with 401", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    const location = await createLocation(fastify, agency.agencyId);
    const minted = await mintLocationToken(fastify, location.locationId, agency.companyToken);
    // Tamper with the payload segment: signature no longer matches.
    const parts = minted.token.split(".");
    const tamperedPayload = `A${parts[1].slice(1)}`;
    const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
    assert.equal((await verify(fastify, tampered)).statusCode, 401);
    // Token signed with a different secret.
    const wrongSecret = mintToken("another-secret", {
      type: "location",
      agencyId: agency.agencyId,
      locationId: location.locationId,
    });
    assert.equal((await verify(fastify, wrongSecret.token)).statusCode, 401);
    // Garbage and missing token.
    assert.equal((await verify(fastify, "not-a-token")).statusCode, 401);
    const missing = await fastify.inject({
      method: "POST",
      url: "/internal/verify",
      payload: {},
    });
    assert.equal(missing.statusCode, 401);
    await fastify.close();
  });

  it("verify rejects an unknown jti with 401", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    const location = await createLocation(fastify, agency.agencyId);
    // Correct secret, correct shape, but the jti was never stored.
    const forged = mintToken(SECRET, {
      type: "location",
      agencyId: agency.agencyId,
      locationId: location.locationId,
    });
    assert.equal((await verify(fastify, forged.token)).statusCode, 401);
    await fastify.close();
  });

  it("rotate revokes the old token: old verifies 401, new verifies 200", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    const location = await createLocation(fastify, agency.agencyId);
    const oldMinted = await mintLocationToken(fastify, location.locationId, agency.companyToken);
    assert.equal((await verify(fastify, oldMinted.token)).statusCode, 200);

    const rotated = await fastify.inject({
      method: "POST",
      url: `/v1/locations/${location.locationId}/tokens/rotate`,
      headers: { authorization: `Bearer ${agency.companyToken}` },
    });
    assert.equal(rotated.statusCode, 201, rotated.body);
    const newToken = (JSON.parse(rotated.body) as { token: string }).token;
    assert.notEqual(newToken, oldMinted.token);
    assert.equal((await verify(fastify, oldMinted.token)).statusCode, 401);
    const fresh = await verify(fastify, newToken);
    assert.equal(fresh.statusCode, 200, fresh.body);
    assert.equal(JSON.parse(fresh.body).locationId, location.locationId);
    await fastify.close();
  });

  it("company token for agency A cannot mint for agency B's location (403)", async () => {
    const fastify = app();
    const agencyA = await createAgency(fastify, "Agency A");
    const agencyB = await createAgency(fastify, "Agency B");
    const locationB = await createLocation(fastify, agencyB.agencyId);
    const res = await fastify.inject({
      method: "POST",
      url: `/v1/locations/${locationB.locationId}/tokens`,
      headers: { authorization: `Bearer ${agencyA.companyToken}` },
    });
    assert.equal(res.statusCode, 403);
    // And it cannot rotate B's tokens either.
    const rotated = await fastify.inject({
      method: "POST",
      url: `/v1/locations/${locationB.locationId}/tokens/rotate`,
      headers: { authorization: `Bearer ${agencyA.companyToken}` },
    });
    assert.equal(rotated.statusCode, 403);
    await fastify.close();
  });

  it("mint with a location token (not company) is 403; mint with no token is 401", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    const location = await createLocation(fastify, agency.agencyId);
    const minted = await mintLocationToken(fastify, location.locationId, agency.companyToken);
    const withLocationToken = await fastify.inject({
      method: "POST",
      url: `/v1/locations/${location.locationId}/tokens`,
      headers: { authorization: `Bearer ${minted.token}` },
    });
    assert.equal(withLocationToken.statusCode, 403);
    const noToken = await fastify.inject({
      method: "POST",
      url: `/v1/locations/${location.locationId}/tokens`,
    });
    assert.equal(noToken.statusCode, 401);
    await fastify.close();
  });

  it("mint for an unknown location is 404", async () => {
    const fastify = app();
    const agency = await createAgency(fastify);
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/locations/loc_doesnotexist/tokens",
      headers: { authorization: `Bearer ${agency.companyToken}` },
    });
    assert.equal(res.statusCode, 404);
    await fastify.close();
  });

  it("/healthz is 200 and /readyz is 200 with a working pool", async () => {
    const fastify = app();
    const health = await fastify.inject({ method: "GET", url: "/healthz" });
    assert.equal(health.statusCode, 200);
    const ready = await fastify.inject({ method: "GET", url: "/readyz" });
    assert.equal(ready.statusCode, 200);
    await fastify.close();
  });
});
