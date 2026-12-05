import { createRequire } from "node:module";

// NEVER `import { Pool } from "pg"`: with moduleResolution NodeNext, tsx could
// resolve that import to the types-only @types/pg stub (no JS) and crash with
// ERR_MODULE_NOT_FOUND. Requiring through createRequire always loads the real
// driver (pg's exports map). This is the ONLY pg import in the repo.
const require = createRequire(import.meta.url);
const { Pool } = require("pg") as typeof import("pg");
// The destructured value above is not usable as a type; alias the pg Pool
// type explicitly for the Map / getPool annotations below.
type Pool = import("pg").Pool;

const pools = new Map<string, Pool>();

function assertSchemaName(schema: string): void {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) {
    throw new Error(`invalid schema name: ${schema}`);
  }
}

/**
 * Singleton pg Pool per schema. Every connection from the pool has its
 * search_path set to the schema (plus public as fallback), so unqualified
 * table names resolve inside that service's schema.
 */
export function getPool(schema: string): Pool {
  assertSchemaName(schema);
  const existing = pools.get(schema);
  if (existing) {
    return existing;
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured");
  }
  const pool = new Pool({ connectionString });
  pool.on("connect", (client) => {
    void client.query(`SET search_path TO "${schema}", public`);
  });
  pools.set(schema, pool);
  return pool;
}

/** Test/dev seam: close all pools created by getPool. */
export async function closePools(): Promise<void> {
  const closing = [...pools.values()].map((pool) => pool.end());
  pools.clear();
  await Promise.all(closing);
}
