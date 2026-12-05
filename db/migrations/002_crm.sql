-- POC #1 migration 002 — crm schema (contact-crm)
-- Idempotent: safe to re-run.
-- CONTRACT.md: crm.contacts / crm.opportunities / crm.timeline_events
-- Upsert key: UNIQUE(location_id, email) and UNIQUE(location_id, phone).
--
-- Step 4 addition (not in LLD-3, documented deviation): crm.contact_leads,
-- the (location_id, lead_id) -> contact_id mapping. NATS delivers at-least-once,
-- so a redelivered lead.created must not create a second contact. The mapping
-- row is written in the SAME transaction as the upsert, so checking it first
-- makes redelivery a no-op.

CREATE SCHEMA IF NOT EXISTS crm;

CREATE TABLE IF NOT EXISTS crm.contacts (
  id             uuid PRIMARY KEY,
  location_id text NOT NULL,
  email          text,
  phone          text,
  name           text,
  pipeline_stage text NOT NULL DEFAULT 'New',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (location_id, email),
  UNIQUE (location_id, phone)
);

CREATE TABLE IF NOT EXISTS crm.contact_leads (
  location_id text NOT NULL,
  lead_id     text NOT NULL,
  contact_id  uuid NOT NULL REFERENCES crm.contacts (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (location_id, lead_id)
);

CREATE TABLE IF NOT EXISTS crm.opportunities (
  id          uuid PRIMARY KEY,
  location_id text NOT NULL,
  contact_id  uuid REFERENCES crm.contacts (id),
  stage       text,
  value_cents int,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS crm.timeline_events (
  id          uuid PRIMARY KEY,
  location_id text NOT NULL,
  contact_id  uuid,
  type        text NOT NULL,
  payload     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_contacts_location_id
  ON crm.contacts (location_id);
CREATE INDEX IF NOT EXISTS idx_contact_leads_contact_id
  ON crm.contact_leads (contact_id);
CREATE INDEX IF NOT EXISTS idx_opportunities_location_id
  ON crm.opportunities (location_id);
CREATE INDEX IF NOT EXISTS idx_timeline_location_contact
  ON crm.timeline_events (location_id, contact_id);
