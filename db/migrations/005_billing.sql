-- POC #1 migration 005 — billing schema (billing-meter)
-- Idempotent: safe to re-run.
-- CONTRACT.md: billing.wallets / billing.ledger with
-- UNIQUE(ref_id, type) — ledger replay dedupes to 200 {deduped:true}.

CREATE SCHEMA IF NOT EXISTS billing;

CREATE TABLE IF NOT EXISTS billing.wallets (
  location_id text PRIMARY KEY,
  balance     int NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS billing.ledger (
  id          uuid PRIMARY KEY,
  location_id text NOT NULL,
  ref_id      text NOT NULL,
  type        text NOT NULL,
  units       int NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ref_id, type)
);

CREATE INDEX IF NOT EXISTS idx_ledger_location_id
  ON billing.ledger (location_id);
