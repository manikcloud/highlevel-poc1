/**
 * control-api store: Postgres access for control.agencies,
 * control.locations and control.location_tokens (db/migrations/001_control.sql).
 * Every query is schema-qualified. No "pg" import here — the pool comes
 * from getPool() in @poc1/common; PoolLike is a structural type like
 * services/contact-crm/src/store.ts.
 *
 * control.location_tokens.location_id is NULLABLE (migration 001):
 * location rows carry the location id, company rows carry NULL — a company
 * token has no location. Every minted token (company and location) is
 * stored as a row (token_hash = sha256(jti), jti in the jti column) and
 * /internal/verify checks the row for both types, so company tokens are
 * individually revocable via revoked_at just like location tokens.
 * No company-token revoke endpoint exists in the contract; revocation is
 * done by updating revoked_at directly (see revokeTokenByHash).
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

/** Structural DB handle: either a PoolLike or a PoolClientLike (transaction). */
export type Db = Pick<PoolLike, "query">;

export interface Agency {
  id: string;
  name: string;
  createdAt: string;
}

export interface Location {
  id: string;
  agencyId: string;
  name: string;
  createdAt: string;
}

export interface TokenRow {
  locationId: string | null;
  tokenHash: string;
  jti: string;
  type: string;
  revokedAt: string | null;
}

function rowToAgency(row: any): Agency {
  return { id: row.id, name: row.name, createdAt: row.created_at };
}

function rowToLocation(row: any): Location {
  return {
    id: row.id,
    agencyId: row.agency_id,
    name: row.name,
    createdAt: row.created_at,
  };
}

function rowToToken(row: any): TokenRow {
  return {
    locationId: row.location_id,
    tokenHash: row.token_hash,
    jti: row.jti,
    type: row.type,
    revokedAt: row.revoked_at ?? null,
  };
}

export async function createAgency(pool: PoolLike, id: string, name: string): Promise<Agency> {
  const res = await pool.query(
    "INSERT INTO control.agencies (id, name) VALUES ($1, $2) RETURNING id, name, created_at",
    [id, name],
  );
  return rowToAgency(res.rows[0]);
}

export async function findAgencyById(pool: PoolLike, id: string): Promise<Agency | null> {
  const res = await pool.query(
    "SELECT id, name, created_at FROM control.agencies WHERE id = $1",
    [id],
  );
  return res.rows.length > 0 ? rowToAgency(res.rows[0]) : null;
}

export async function createLocation(
  pool: PoolLike,
  id: string,
  agencyId: string,
  name: string,
): Promise<Location> {
  const res = await pool.query(
    "INSERT INTO control.locations (id, agency_id, name) VALUES ($1, $2, $3) RETURNING id, agency_id, name, created_at",
    [id, agencyId, name],
  );
  return rowToLocation(res.rows[0]);
}

export async function findLocationById(pool: PoolLike, id: string): Promise<Location | null> {
  const res = await pool.query(
    "SELECT id, agency_id, name, created_at FROM control.locations WHERE id = $1",
    [id],
  );
  return res.rows.length > 0 ? rowToLocation(res.rows[0]) : null;
}

export interface InsertTokenInput {
  locationId: string | null;
  tokenHash: string;
  jti: string;
  type: "location" | "company";
}

export async function insertToken(db: Db, input: InsertTokenInput): Promise<TokenRow> {
  const res = await db.query(
    "INSERT INTO control.location_tokens (id, location_id, token_hash, jti, type) VALUES (gen_random_uuid(), $1, $2, $3, $4) RETURNING id, location_id, token_hash, jti, type, revoked_at, created_at",
    [input.locationId, input.tokenHash, input.jti, input.type],
  );
  return rowToToken(res.rows[0]);
}

export async function findTokenByHash(pool: PoolLike, tokenHash: string): Promise<TokenRow | null> {
  const res = await pool.query(
    "SELECT location_id, token_hash, jti, type, revoked_at FROM control.location_tokens WHERE token_hash = $1",
    [tokenHash],
  );
  return res.rows.length > 0 ? rowToToken(res.rows[0]) : null;
}

/** Revoke all live location-type tokens for one location. Returns the count revoked. */
export async function revokeLocationTokens(db: Db, locationId: string): Promise<number> {
  const res = await db.query(
    "UPDATE control.location_tokens SET revoked_at = now() WHERE location_id = $1 AND type = 'location' AND revoked_at IS NULL",
    [locationId],
  );
  return res.rowCount ?? 0;
}

/** Revoke one token row by its token_hash (sha256 of the jti). Returns true if a live row was revoked. */
export async function revokeTokenByHash(db: Db, tokenHash: string): Promise<boolean> {
  const res = await db.query(
    "UPDATE control.location_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL",
    [tokenHash],
  );
  return (res.rowCount ?? 0) > 0;
}
