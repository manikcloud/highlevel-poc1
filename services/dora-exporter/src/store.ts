/**
 * dora-exporter store: Postgres access for dora.deployments and
 * dora.incidents (db/migrations/006_dora.sql). Every query is
 * schema-qualified. No "pg" import here — the pool comes from getPool()
 * in @poc1/common; PoolLike is a structural type like
 * services/contact-crm/src/store.ts.
 *
 * These are ops tables, not tenant tables: there is no location_id column
 * (DORA is measured per service across the whole deployment, not per
 * tenant), so no location filter applies here.
 */

export interface PoolClientLike {
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: any[]; rowCount: number | null }>;
  release(): void;
}

export interface PoolLike {
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: any[]; rowCount: number | null }>;
  connect(): Promise<PoolClientLike>;
}

export interface Deployment {
  id: string;
  service: string;
  commit: string | null;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface Incident {
  id: string;
  service: string;
  title: string;
  startedAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface RecordDeploymentInput {
  service: string;
  commit: string | null;
  status: "success" | "failure";
  startedAt: string;
  finishedAt: string;
}

export interface RecordIncidentInput {
  service: string;
  title: string;
  startedAt: string;
  resolvedAt?: string | null;
}

/** pg returns timestamptz as Date; the fake pool returns ISO strings. */
function toIso(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function rowToDeployment(row: any): Deployment {
  return {
    id: row.id,
    service: row.service,
    commit: row.commit_sha ?? null,
    status: row.status,
    startedAt: toIso(row.started_at),
    finishedAt: toIso(row.finished_at),
    createdAt: toIso(row.created_at) ?? "",
  };
}

function rowToIncident(row: any): Incident {
  return {
    id: row.id,
    service: row.service,
    title: row.title,
    startedAt: toIso(row.started_at),
    resolvedAt: toIso(row.resolved_at),
    createdAt: toIso(row.created_at) ?? "",
  };
}

export async function recordDeployment(
  pool: PoolLike,
  input: RecordDeploymentInput,
): Promise<Deployment> {
  const res = await pool.query(
    "INSERT INTO dora.deployments (id, service, commit_sha, status, started_at, finished_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5) RETURNING id, service, commit_sha, status, started_at, finished_at, created_at",
    [input.service, input.commit, input.status, input.startedAt, input.finishedAt],
  );
  return rowToDeployment(res.rows[0]);
}

export async function recordIncident(
  pool: PoolLike,
  input: RecordIncidentInput,
): Promise<Incident> {
  const res = await pool.query(
    "INSERT INTO dora.incidents (id, service, title, started_at, resolved_at) VALUES (gen_random_uuid(), $1, $2, $3, $4) RETURNING id, service, title, started_at, resolved_at, created_at",
    [input.service, input.title, input.startedAt, input.resolvedAt ?? null],
  );
  return rowToIncident(res.rows[0]);
}

export async function listDeployments(pool: PoolLike): Promise<Deployment[]> {
  const res = await pool.query(
    "SELECT id, service, commit_sha, status, started_at, finished_at, created_at FROM dora.deployments ORDER BY created_at ASC",
  );
  return res.rows.map(rowToDeployment);
}

export async function listIncidents(pool: PoolLike): Promise<Incident[]> {
  const res = await pool.query(
    "SELECT id, service, title, started_at, resolved_at, created_at FROM dora.incidents ORDER BY created_at ASC",
  );
  return res.rows.map(rowToIncident);
}

export async function findIncidentById(pool: PoolLike, id: string): Promise<Incident | null> {
  const res = await pool.query(
    "SELECT id, service, title, started_at, resolved_at, created_at FROM dora.incidents WHERE id = $1",
    [id],
  );
  return res.rows.length > 0 ? rowToIncident(res.rows[0]) : null;
}

export async function resolveIncident(
  pool: PoolLike,
  id: string,
  resolvedAt: string,
): Promise<Incident | null> {
  const res = await pool.query(
    "UPDATE dora.incidents SET resolved_at = $1 WHERE id = $2 RETURNING id, service, title, started_at, resolved_at, created_at",
    [resolvedAt, id],
  );
  return res.rows.length > 0 ? rowToIncident(res.rows[0]) : null;
}
