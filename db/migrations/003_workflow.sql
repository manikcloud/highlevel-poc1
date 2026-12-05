-- POC #1 migration 003 — workflow schema (workflow-engine)
-- Idempotent: safe to re-run.
-- CONTRACT.md: workflow.workflows / workflow.executions /
-- workflow.execution_steps / workflow.sent_actions.
-- Dedupe anchor: workflow.sent_actions.idempotency_key UNIQUE — the row
-- is written BEFORE any send, so a kill mid-wait can never double-send.

CREATE SCHEMA IF NOT EXISTS workflow;

CREATE TABLE IF NOT EXISTS workflow.workflows (
  id          uuid PRIMARY KEY,
  location_id text NOT NULL,
  name        text NOT NULL,
  steps       jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workflow.executions (
  id           uuid PRIMARY KEY,
  location_id text NOT NULL,
  workflow_id  uuid REFERENCES workflow.workflows (id),
  contact_id   uuid,
  status       text NOT NULL,
  current_step int NOT NULL DEFAULT 0,
  next_run_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workflow.execution_steps (
  id           uuid PRIMARY KEY,
  execution_id uuid NOT NULL REFERENCES workflow.executions (id),
  step_index   int NOT NULL,
  status       text NOT NULL,
  attempts     int NOT NULL DEFAULT 0,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workflow.sent_actions (
  id              uuid PRIMARY KEY,
  location_id text NOT NULL,
  execution_id    uuid REFERENCES workflow.executions (id),
  idempotency_key text NOT NULL UNIQUE,
  channel         text,
  status          text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_executions_location_next_run
  ON workflow.executions (location_id, next_run_at);
CREATE INDEX IF NOT EXISTS idx_execution_steps_execution_id
  ON workflow.execution_steps (execution_id);
CREATE INDEX IF NOT EXISTS idx_sent_actions_location_id
  ON workflow.sent_actions (location_id);
