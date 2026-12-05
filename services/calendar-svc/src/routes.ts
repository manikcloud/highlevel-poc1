/**
 * calendar-svc routes. Every route is location-scoped: the Bearer token's
 * locationId must equal the path :locationId (requireLocation -> 401/403).
 * Creates publish appointment.booked; completing publishes
 * appointment.completed. Both envelopes carry eventId/locationId/traceId/at
 * plus appointmentId, contactId, calendarId (and startsAt/endsAt on booked).
 */
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { ApiError, requireLocation } from "@poc1/common";
import type { NatsMessage } from "@poc1/common";
import type { PoolLike } from "./store.ts";
import { AppointmentClashError, completeAppointment, createAppointment, listAppointments } from "./store.ts";

export type PublishFn = (subject: string, msg: NatsMessage) => Promise<void>;

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asValidIso(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString();
}

function envelope(locationId: string): { eventId: string; locationId: string; traceId: string; at: string } {
  return {
    eventId: randomUUID(),
    locationId,
    traceId: randomUUID(),
    at: new Date().toISOString(),
  };
}

export function registerCalendarRoutes(
  fastify: FastifyInstance,
  pool: PoolLike,
  publish: PublishFn,
): void {
  fastify.post("/v1/locations/:locationId/appointments", async (request, reply) => {
    const { locationId } = request.params as { locationId: string };
    await requireLocation(request, locationId);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const contactId = asNonEmptyString(body.contactId);
    const calendarId = asNonEmptyString(body.calendarId);
    const startsAt = asValidIso(body.startsAt);
    const endsAt = asValidIso(body.endsAt);
    if (!contactId || !calendarId || !startsAt || !endsAt) {
      throw new ApiError(400, "contactId, calendarId, startsAt and endsAt are required and must be valid");
    }
    if (startsAt >= endsAt) {
      throw new ApiError(400, "startsAt must be before endsAt");
    }
    let appointment;
    try {
      appointment = await createAppointment(pool, {
        locationId,
        contactId,
        calendarId,
        startsAt,
        endsAt,
      });
    } catch (err) {
      if (err instanceof AppointmentClashError) {
        throw new ApiError(409, err.message);
      }
      throw err;
    }
    await publish("appointment.booked", {
      ...envelope(locationId),
      appointmentId: appointment.id,
      contactId: appointment.contactId,
      calendarId: appointment.calendarId,
      startsAt: appointment.startsAt,
      endsAt: appointment.endsAt,
    });
    return reply.status(201).send({ appointment });
  });

  fastify.get("/v1/locations/:locationId/appointments", async (request) => {
    const { locationId } = request.params as { locationId: string };
    await requireLocation(request, locationId);
    const appointments = await listAppointments(pool, locationId);
    return { appointments };
  });

  fastify.post("/v1/locations/:locationId/appointments/:id/complete", async (request) => {
    const { locationId, id } = request.params as { locationId: string; id: string };
    await requireLocation(request, locationId);
    const appointment = await completeAppointment(pool, locationId, id);
    if (!appointment) {
      throw new ApiError(404, "appointment not found");
    }
    await publish("appointment.completed", {
      ...envelope(locationId),
      appointmentId: appointment.id,
      contactId: appointment.contactId,
      calendarId: appointment.calendarId,
    });
    return { appointment };
  });
}
