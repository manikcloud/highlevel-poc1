import { Redis } from "ioredis";

/** Minimal Redis surface the helpers need; real ioredis client or a test fake. */
export interface RedisClientLike {
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: (string | number)[]): Promise<string | null>;
  zadd(key: string, score: number, member: string): Promise<number>;
  quit?(): Promise<unknown>;
}

let defaultClient: RedisClientLike | null = null;

export function getRedisClient(): RedisClientLike {
  if (!defaultClient) {
    const url = process.env.REDIS_URL;
    if (!url) {
      throw new Error("REDIS_URL is not configured");
    }
    defaultClient = new Redis(url) as unknown as RedisClientLike;
  }
  return defaultClient;
}

/** Test seam: replace the shared client (pass null to reset). */
export function setRedisClient(client: RedisClientLike | null): void {
  defaultClient = client;
}

export interface BucketResult {
  allowed: boolean;
  remaining: number;
}

/**
 * Fixed-window token bucket, per location: `limit` requests per
 * `windowSec` seconds. Key: `bucket:{locationId}:{window}` where window
 * is the epoch window number. First request in a window sets the TTL.
 */
export async function tokenBucket(
  locationId: string,
  limit = 100,
  windowSec = 10,
  client: RedisClientLike | null = null,
): Promise<BucketResult> {
  const redis = client ?? getRedisClient();
  const window = Math.floor(Date.now() / 1000 / windowSec);
  const key = `bucket:${locationId}:${window}`;
  const count = await redis.incr(key);
  if (count === 1) {
    await redis.expire(key, windowSec);
  }
  return { allowed: count <= limit, remaining: Math.max(0, limit - count) };
}

const IDEM_TTL_SECONDS = 24 * 60 * 60;

function idemKey(locationId: string, key: string): string {
  return `idem:${locationId}:${key}`;
}

/** Returns the stored value for a key, or null on a miss. */
export async function checkIdempotency(
  locationId: string,
  key: string,
  client: RedisClientLike | null = null,
): Promise<string | null> {
  const redis = client ?? getRedisClient();
  return redis.get(idemKey(locationId, key));
}

/**
 * Stores a value under the key, only if absent (SET NX, 24h TTL).
 * Returns true when stored, false when the key already existed.
 */
export async function storeIdempotency(
  locationId: string,
  key: string,
  value: string,
  client: RedisClientLike | null = null,
): Promise<boolean> {
  const redis = client ?? getRedisClient();
  const res = await redis.set(idemKey(locationId, key), value, "EX", IDEM_TTL_SECONDS, "NX");
  return res === "OK";
}
