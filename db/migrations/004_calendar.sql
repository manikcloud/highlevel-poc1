-- POC #1 migration 004 — calendar schema (calendar-svc)
-- Idempotent: safe to re-run.
-- CONTRACT.md: calendar.appointments with
-- UNIQUE(location_id, calendar_id, starts_at) — the clash guard that makes
-- parallel same-slot bookings resolve to one 201 + one 409.

CREATE SCHEMA IF NOT EXISTS calendar;

CREATE TABLE IF NOT EXISTS calendar.appointments (
  id          uuid PRIMARY KEY,
  location_id text NOT NULL,
  calendar_id text NOT NULL,
  contact_id  uuid,
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  status      text NOT NULL DEFAULT 'booked',
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (location_id, calendar_id, starts_at)
);

CREATE INDEX IF NOT EXISTS idx_appointments_location_id
  ON calendar.appointments (location_id);
CREATE INDEX IF NOT EXISTS idx_appointments_contact_id
  ON calendar.appointments (contact_id);
