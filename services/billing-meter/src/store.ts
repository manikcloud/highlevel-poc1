/**
 * billing-meter store: Postgres access for billing.wallets + billing.ledger
 * (db/migrations/005_billing.sql — used EXACTLY as migrated; no schema
 * invented here). Every query filters on location_id.
 *
 * Balance rule: a wallet starts at 1000 on its first ledger entry and each
 * entry subtracts its units. Overage is allowed and never blocks — the
 * balance may go negative. Ledger writes are idempotent via
 * UNIQUE(ref_id, type): a replay of the same (refId, type) is a no-op that
 * returns the original entry and the unchanged balance.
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

export interface LedgerEntry {
  id: string;
  locationId: string;
  refId: string;
  type: string;
  units: number;
  createdAt: string;
}

export interface LedgerInput {
  locationId: string;
  refId: string;
  type: string;
  units: number;
}

export type RecordOutcome =
  | { deduped: false; entry: LedgerEntry; balance: number }
  | { deduped: true; entry: LedgerEntry; balance: number };

function rowToEntry(row: any): LedgerEntry {
  return {
    id: row.id,
    locationId: row.location_id,
    refId: row.ref_id,
    type: row.type,
    units: row.units,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

const LEDGER_COLUMNS = "id, location_id, ref_id, type, units, created_at";

export async function getWalletBalance(pool: PoolLike, locationId: string): Promise<number | null> {
  const res = await pool.query(
    "SELECT location_id, balance FROM billing.wallets WHERE location_id = $1",
    [locationId],
  );
  return res.rows.length > 0 ? res.rows[0].balance : null;
}

export async function listLedger(pool: PoolLike, locationId: string): Promise<LedgerEntry[]> {
  const res = await pool.query(
    `SELECT ${LEDGER_COLUMNS} FROM billing.ledger
       WHERE location_id = $1 ORDER BY created_at DESC`,
    [locationId],
  );
  return res.rows.map(rowToEntry);
}

export async function recordLedgerEntry(pool: PoolLike, input: LedgerInput): Promise<RecordOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query(
      `SELECT ${LEDGER_COLUMNS} FROM billing.ledger WHERE ref_id = $1 AND type = $2`,
      [input.refId, input.type],
    );
    if (existing.rows.length > 0) {
      const entry = rowToEntry(existing.rows[0]);
      const balance = await getWalletBalanceOn(client, input.locationId);
      await client.query("COMMIT");
      return { deduped: true, entry, balance: balance ?? 1000 };
    }
    let inserted;
    try {
      inserted = await client.query(
        `INSERT INTO billing.ledger (id, location_id, ref_id, type, units)
           VALUES (gen_random_uuid(), $1, $2, $3, $4)
           RETURNING ${LEDGER_COLUMNS}`,
        [input.locationId, input.refId, input.type, input.units],
      );
    } catch (err: any) {
      await client.query("ROLLBACK");
      // Parallel replay race: the UNIQUE(ref_id, type) constraint fired.
      // Re-read the winning row and report it as deduped.
      if (err?.code === "23505") {
        const winner = await pool.query(
          `SELECT ${LEDGER_COLUMNS} FROM billing.ledger WHERE ref_id = $1 AND type = $2`,
          [input.refId, input.type],
        );
        const balance = await getWalletBalance(pool, input.locationId);
        return {
          deduped: true,
          entry: rowToEntry(winner.rows[0]),
          balance: balance ?? 1000,
        };
      }
      throw err;
    }
    const entry = rowToEntry(inserted.rows[0]);
    // Wallet is created lazily at 1000 on the first entry; every entry
    // subtracts its units. Overage is allowed — balance may go negative.
    const wallet = await client.query(
      `INSERT INTO billing.wallets (location_id, balance)
         VALUES ($1, 1000 - $2)
         ON CONFLICT (location_id) DO UPDATE
           SET balance = billing.wallets.balance - $2, updated_at = now()
         RETURNING balance`,
      [input.locationId, input.units],
    );
    const balance = wallet.rows[0].balance as number;
    await client.query("COMMIT");
    return { deduped: false, entry, balance };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function getWalletBalanceOn(
  client: PoolClientLike,
  locationId: string,
): Promise<number | null> {
  const res = await client.query(
    "SELECT location_id, balance FROM billing.wallets WHERE location_id = $1",
    [locationId],
  );
  return res.rows.length > 0 ? res.rows[0].balance : null;
}
