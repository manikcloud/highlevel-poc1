-- POC #1 migration 001 — control schema (control-api)
-- Idempotent: safe to re-run. Runs on first postgres start via
-- /docker-entrypoint-initdb.d (mounted read-only in docker-compose.yml).
-- CONTRACT.md: control.agencies / control.locations / control.location_tokens

CREATE SCHEMA IF NOT EXISTS control;

CREATE TABLE IF NOT EXISTS control.agencies (
  id         text PRIMARY KEY,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS control.locations (
  id         text PRIMARY KEY,
  agency_id text NOT NULL REFERENCES control.agencies (id),
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS control.location_tokens (
  id          uuid PRIMARY KEY,
  location_id text REFERENCES control.locations (id),
  token_hash  text NOT NULL,
  jti         text NOT NULL UNIQUE,
  type        text NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_location_tokens_location_id
  ON control.location_tokens (location_id);
CREATE INDEX IF NOT EXISTS idx_location_tokens_token_hash
  ON control.location_tokens (token_hash);
