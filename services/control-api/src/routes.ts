/**
 * control-api routes (CONTRACT.md :3000).
 *
 * Auth notes (documented deviations / bootstrap rules):
 * - POST /v1/agencies and POST /v1/locations carry NO auth: they are the
 *   bootstrap endpoints. The agency response returns the company token
 *   (contract deviation: the LLD lists only {agencyId, name}, but without
 *   a returned company token there is no way to obtain one).
 * - POST /v1/locations/:locationId/tokens and .../tokens/rotate require a
 *   COMPANY token for the agency that owns the location (else 401/403).
 *   A company token must never mint or rotate tokens for another agency's
 *   location — the agency match is checked against the location row.
 * - POST /internal/verify carries NO auth: it IS the verification endpoint
 *   every other service calls. Steps: HS256 signature -> payload -> the
 *   token's sha256(jti) must exist in control.location_tokens with
 *   revoked_at IS NULL and the row's type/location_id matching the payload
 *   (company rows have location_id NULL). Anything else -> 401, including
 *   unknown jti, revoked token, bad signature or a malformed token.
 *   locationId is returned only for location tokens (null for company).
 * - Tokens carry no exp (demo only); see tokens.ts.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ApiError, createLogger } from "@poc1/common";
import type { PoolLike } from "./store.ts";
import {
  createAgency,
  createLocation,
  findAgencyById,
  findLocationById,
  findTokenByHash,
  insertToken,
  revokeLocationTokens,
} from "./store.ts";
import { mintToken, randomPrefixedId, sha256Hex, verifyTokenSignature } from "./tokens.ts";
import type { TokenPayload } from "./tokens.ts";

const log = createLogger("control-api");

export interface ControlRoutesOptions {
  tokenSecret: string;
}

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  const bearer = Array.isArray(header) ? header[0] : header;
  if (!bearer || !bearer.startsWith("Bearer ")) {
    return null;
  }
  const token = bearer.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Company-token auth for the mint/rotate endpoints. 401 on missing/bad
 * token, unknown jti or revoked token; 403 when the token is not a
 * company token. The token row (location_id NULL) must exist and be live.
 */
async function authenticateCompanyToken(
  request: FastifyRequest,
  pool: PoolLike,
  tokenSecret: string,
): Promise<TokenPayload> {
  const raw = bearerToken(request);
  if (!raw) {
    throw new ApiError(401, "missing authorization token");
  }
  const payload = verifyTokenSignature(raw, tokenSecret);
  if (!payload) {
    throw new ApiError(401, "invalid token");
  }
  if (payload.type !== "company") {
    throw new ApiError(403, "company token required");
  }
  const row = await findTokenByHash(pool, sha256Hex(payload.jti));
  if (!row || row.revokedAt !== null || row.type !== "company" || row.locationId !== null) {
    throw new ApiError(401, "invalid token");
  }
  const agency = await findAgencyById(pool, payload.agencyId);
  if (!agency) {
    throw new ApiError(401, "invalid token");
  }
  return payload;
}

export function registerControlRoutes(
  fastify: FastifyInstance,
  pool: PoolLike,
  options: ControlRoutesOptions,
): void {
  const { tokenSecret } = options;

  fastify.post("/v1/agencies", async (request, reply) => {
    const body = request.body as { name?: unknown } | undefined;
    if (!body || !isNonEmptyString(body.name)) {
      throw new ApiError(400, "name is required");
    }
    const agencyId = randomPrefixedId("ag_");
    const agency = await createAgency(pool, agencyId, body.name.trim());
    const minted = mintToken(tokenSecret, { type: "company", agencyId: agency.id });
    // Store the company token row (location_id NULL) so it verifies by
    // DB lookup and can be individually revoked like a location token.
    await insertToken(pool, {
      locationId: null,
      tokenHash: sha256Hex(minted.jti),
      jti: minted.jti,
      type: "company",
    });
    log.info("agency created", { agencyId: agency.id });
    return reply
      .status(201)
      .send({ agencyId: agency.id, name: agency.name, companyToken: minted.token });
  });

  fastify.post("/v1/locations", async (request, reply) => {
    const body = request.body as { agencyId?: unknown; name?: unknown } | undefined;
    if (!body || !isNonEmptyString(body.agencyId) || !isNonEmptyString(body.name)) {
      throw new ApiError(400, "agencyId and name are required");
    }
    const agency = await findAgencyById(pool, body.agencyId);
    if (!agency) {
      throw new ApiError(404, "agency not found");
    }
    const locationId = randomPrefixedId("loc_");
    const location = await createLocation(pool, locationId, agency.id, body.name.trim());
    log.info("location created", { agencyId: agency.id, locationId: location.id });
    return reply
      .status(201)
      .send({ locationId: location.id, agencyId: location.agencyId, name: location.name });
  });

  fastify.post("/v1/locations/:locationId/tokens", async (request, reply) => {
    const { locationId } = request.params as { locationId: string };
    const company = await authenticateCompanyToken(request, pool, tokenSecret);
    const location = await findLocationById(pool, locationId);
    if (!location) {
      throw new ApiError(404, "location not found");
    }
    if (location.agencyId !== company.agencyId) {
      throw new ApiError(403, "location belongs to another agency");
    }
    const minted = mintToken(tokenSecret, {
      type: "location",
      agencyId: company.agencyId,
      locationId: location.id,
    });
    await insertToken(pool, {
      locationId: location.id,
      tokenHash: sha256Hex(minted.jti),
      jti: minted.jti,
      type: "location",
    });
    log.info("location token minted", { agencyId: company.agencyId, locationId: location.id });
    return reply.status(201).send({ token: minted.token, type: "location" });
  });

  fastify.post("/v1/locations/:locationId/tokens/rotate", async (request, reply) => {
    const { locationId } = request.params as { locationId: string };
    const company = await authenticateCompanyToken(request, pool, tokenSecret);
    const location = await findLocationById(pool, locationId);
    if (!location) {
      throw new ApiError(404, "location not found");
    }
    if (location.agencyId !== company.agencyId) {
      throw new ApiError(403, "location belongs to another agency");
    }
    const minted = mintToken(tokenSecret, {
      type: "location",
      agencyId: company.agencyId,
      locationId: location.id,
    });
    // Revoke the old location token(s) and store the new one in one
    // transaction, so the old token fails verification immediately after.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await revokeLocationTokens(client, location.id);
      await insertToken(client, {
        locationId: location.id,
        tokenHash: sha256Hex(minted.jti),
        jti: minted.jti,
        type: "location",
      });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    log.info("location token rotated", { agencyId: company.agencyId, locationId: location.id });
    return reply.status(201).send({ token: minted.token });
  });

  fastify.post("/internal/verify", async (request, reply) => {
    const body = request.body as { token?: unknown } | undefined;
    const token = body?.token;
    if (typeof token !== "string" || token.length === 0) {
      throw new ApiError(401, "invalid token");
    }
    const payload = verifyTokenSignature(token, tokenSecret);
    if (!payload) {
      throw new ApiError(401, "invalid token");
    }
    // Both token types verify the same way: the sha256(jti) row must
    // exist, be unrevoked, and match the payload's type / location.
    // Company rows carry location_id NULL.
    const row = await findTokenByHash(pool, sha256Hex(payload.jti));
    if (!row || row.revokedAt !== null || row.type !== payload.type) {
      throw new ApiError(401, "invalid token");
    }
    if (payload.type === "location") {
      if (!payload.locationId || row.locationId !== payload.locationId) {
        throw new ApiError(401, "invalid token");
      }
      return reply.send({
        type: "location",
        agencyId: payload.agencyId,
        locationId: payload.locationId,
      });
    }
    if (row.locationId !== null) {
      throw new ApiError(401, "invalid token");
    }
    return reply.send({ type: "company", agencyId: payload.agencyId, locationId: null });
  });
}
