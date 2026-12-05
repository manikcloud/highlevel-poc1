/**
 * control-api tokens — JWT HS256 implemented with node:crypto ONLY.
 * No jsonwebtoken dependency (mandated). Compact form:
 *   base64url(header) "." base64url(payload) "." base64url(HMAC-SHA256(secret, header.payload))
 * Header is always {"alg":"HS256","typ":"JWT"}. Payload:
 *   {type: "location"|"company", agencyId, locationId?, jti, iat, exp?}
 *
 * Demo tokens carry NO exp claim (no expiry). verifyTokenSignature rejects
 * a token that does carry an exp in the past, but mintToken never sets one.
 * Signature verification is necessary but NOT sufficient for trust: callers
 * must also check the token's jti against control.location_tokens — see
 * routes.ts. Both token types are stored there (company rows carry
 * location_id NULL) and verified by row lookup.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type TokenType = "location" | "company";

export interface TokenPayload {
  type: TokenType;
  agencyId: string;
  locationId?: string;
  jti: string;
  iat: number;
  exp?: number;
}

export interface MintedToken {
  token: string;
  jti: string;
  payload: TokenPayload;
}

const HEADER = { alg: "HS256", typ: "JWT" };

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

/** sha256 hex of a jti — this is what is stored in control.location_tokens.token_hash. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** "ag_" / "loc_" + 12 lowercase hex chars (6 random bytes). */
export function randomPrefixedId(prefix: "ag_" | "loc_"): string {
  return prefix + randomBytes(6).toString("hex");
}

export function mintToken(
  secret: string,
  input: { type: TokenType; agencyId: string; locationId?: string },
): MintedToken {
  const jti = randomBytes(16).toString("hex");
  const payload: TokenPayload = {
    type: input.type,
    agencyId: input.agencyId,
    ...(input.locationId ? { locationId: input.locationId } : {}),
    jti,
    iat: Math.floor(Date.now() / 1000),
  };
  const headerPart = base64url(JSON.stringify(HEADER));
  const payloadPart = base64url(JSON.stringify(payload));
  const signature = createHmac("sha256", secret)
    .update(`${headerPart}.${payloadPart}`)
    .digest();
  return {
    token: `${headerPart}.${payloadPart}.${base64url(signature)}`,
    jti,
    payload,
  };
}

/**
 * Verify the HS256 signature and the payload shape. Returns the payload on
 * success, null on ANY failure (malformed token, bad signature, wrong alg,
 * missing fields, company token carrying a locationId, expired exp).
 * Does NOT consult the database — revocation/registration is the caller's job.
 */
export function verifyTokenSignature(token: string, secret: string): TokenPayload | null {
  try {
    if (typeof token !== "string") {
      return null;
    }
    const parts = token.split(".");
    if (parts.length !== 3) {
      return null;
    }
    const [headerPart, payloadPart, signaturePart] = parts;
    const expected = createHmac("sha256", secret)
      .update(`${headerPart}.${payloadPart}`)
      .digest();
    const actual = Buffer.from(signaturePart, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return null;
    }
    const header = JSON.parse(
      Buffer.from(headerPart, "base64url").toString("utf8"),
    ) as { alg?: unknown };
    if (!header || header.alg !== "HS256") {
      return null;
    }
    const payload = JSON.parse(
      Buffer.from(payloadPart, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    if (!payload || typeof payload !== "object") {
      return null;
    }
    if (payload.type !== "location" && payload.type !== "company") {
      return null;
    }
    if (typeof payload.agencyId !== "string" || payload.agencyId.length === 0) {
      return null;
    }
    if (typeof payload.jti !== "string" || payload.jti.length === 0) {
      return null;
    }
    if (typeof payload.iat !== "number") {
      return null;
    }
    if (payload.locationId !== undefined && typeof payload.locationId !== "string") {
      return null;
    }
    if (payload.type === "company" && payload.locationId) {
      return null;
    }
    if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now()) {
      return null;
    }
    return payload as unknown as TokenPayload;
  } catch {
    return null;
  }
}
