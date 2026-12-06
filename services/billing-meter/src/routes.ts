/**
 * billing-meter routes.
 *
 * POST /internal/ledger is INTENTIONALLY UNAUTHENTICATED (internal-only):
 * it is the same documented tradeoff as carrier-simulator's NO-auth — the
 * endpoint is reachable only inside the poc1 Docker network in the compose
 * setup, and it must never be exposed publicly. It exists so trusted
 * in-network services (workflow-engine, messaging-dispatcher) can record
 * usage without minting location tokens.
 *
 * GET /v1/locations/:locationId/wallet and /ledger are location-scoped:
 * the Bearer token's locationId must equal the path :locationId
 * (requireLocation -> 401/403). A location with no ledger entries yet
 * reports the starting balance of 1000 (its wallet is created lazily on
 * the first ledger entry).
 */
import type { FastifyInstance } from "fastify";
import { ApiError, incCounter, requireLocation } from "@poc1/common";
import type { PoolLike } from "./store.ts";
import { getWalletBalance, listLedger, recordLedgerEntry } from "./store.ts";

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function registerBillingRoutes(fastify: FastifyInstance, pool: PoolLike): void {
  fastify.post("/internal/ledger", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const locationId = asNonEmptyString(body.locationId);
    const refId = asNonEmptyString(body.refId);
    const type = asNonEmptyString(body.type);
    const units = body.units;
    if (!locationId || !refId || !type || typeof units !== "number" || !Number.isInteger(units) || units < 0) {
      throw new ApiError(400, "locationId, refId and type are required and units must be a non-negative integer");
    }
    const result = await recordLedgerEntry(pool, { locationId, refId, type, units });
    if (result.deduped) {
      return reply.status(200).send({ deduped: true, entry: result.entry, balance: result.balance });
    }
    // Only a newly recorded entry is a debit; a deduped replay debits nothing.
    incCounter("wallet_debits_total", { locationId });
    return reply.status(201).send({ entry: result.entry, balance: result.balance });
  });

  fastify.get("/v1/locations/:locationId/wallet", async (request) => {
    const { locationId } = request.params as { locationId: string };
    await requireLocation(request, locationId);
    const balance = await getWalletBalance(pool, locationId);
    return { locationId, balance: balance ?? 1000 };
  });

  fastify.get("/v1/locations/:locationId/ledger", async (request) => {
    const { locationId } = request.params as { locationId: string };
    await requireLocation(request, locationId);
    const entries = await listLedger(pool, locationId);
    return { entries };
  });
}
