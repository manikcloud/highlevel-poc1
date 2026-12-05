/**
 * contact-crm read API. Every route is location-scoped: the Bearer token's
 * locationId must equal the path :locationId (requireLocation -> 401/403).
 * These endpoints exist so the user (and later services) can verify what the
 * lead.created consumer wrote. No list-all endpoint in this step.
 */
import type { FastifyInstance } from "fastify";
import { ApiError, requireLocation } from "@poc1/common";
import type { PoolLike } from "./store.ts";
import {
  findContactByEmail,
  findContactById,
  findContactByLeadId,
  findContactByPhone,
} from "./store.ts";

export function registerContactRoutes(fastify: FastifyInstance, pool: PoolLike): void {
  fastify.get("/v1/locations/:locationId/contacts/lead/:leadId", async (request) => {
    const { locationId, leadId } = request.params as {
      locationId: string;
      leadId: string;
    };
    await requireLocation(request, locationId);
    const contact = await findContactByLeadId(pool, locationId, leadId);
    if (!contact) {
      throw new ApiError(404, "contact not found for lead");
    }
    return { contact };
  });

  fastify.get("/v1/locations/:locationId/contacts/:contactId", async (request) => {
    const { locationId, contactId } = request.params as {
      locationId: string;
      contactId: string;
    };
    await requireLocation(request, locationId);
    const contact = await findContactById(pool, locationId, contactId);
    if (!contact) {
      throw new ApiError(404, "contact not found");
    }
    return { contact };
  });

  fastify.get("/v1/locations/:locationId/contacts", async (request) => {
    const { locationId } = request.params as { locationId: string };
    await requireLocation(request, locationId);
    const query = request.query as { email?: string; phone?: string };
    if (query.email && query.phone) {
      throw new ApiError(400, "supply only one of email or phone");
    }
    if (query.email) {
      const contact = await findContactByEmail(pool, locationId, query.email);
      return { contacts: contact ? [contact] : [] };
    }
    if (query.phone) {
      const contact = await findContactByPhone(pool, locationId, query.phone);
      return { contacts: contact ? [contact] : [] };
    }
    return { contacts: [] };
  });
}
