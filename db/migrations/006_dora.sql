-- POC #1 migration 006 — dora schema (dora-exporter)
-- Idempotent: safe to re-run.
-- CONTRACT.md: dora.deployments / dora.incidents. The exporter reads
-- these (plus Jenkins + Git) to compute deploy frequency, lead time,
-- change failure rate and time to restore.

CREATE SCHEMA IF NOT EXISTS dora;

CREATE TABLE IF NOT EXISTS dora.deployments (
  id          uuid PRIMARY KEY,
  service     text NOT NULL,
  commit_sha  text,
  status      text NOT NULL,
  started_at  timestamptz,
  finished_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dora.incidents (
  id          uuid PRIMARY KEY,
  service     text NOT NULL,
  title       text NOT NULL,
  started_at  timestamptz,
  resolved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_deployments_service_created
  ON dora.deployments (service, created_at);
CREATE INDEX IF NOT EXISTS idx_incidents_service_created
  ON dora.incidents (service, created_at);
