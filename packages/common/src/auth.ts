import { ApiError } from "./errors.ts";

export interface VerifiedToken {
  type: "location" | "company";
  agencyId: string;
  locationId?: string;
}

interface VerifyResponse {
  type: "location" | "company";
  agencyId: string;
  locationId?: string;
}

function controlApiUrl(): string {
  const url = process.env.CONTROL_API_URL;
  if (!url) {
    throw new ApiError(500, "CONTROL_API_URL is not configured");
  }
  return url.replace(/\/$/, "");
}

/**
 * Verify a token against control-api. Any non-200 (or network failure)
 * is a 401 — a token that cannot be verified is not trusted.
 */
export async function verifyToken(token: string): Promise<VerifiedToken> {
  let res: Response;
  try {
    res = await fetch(`${controlApiUrl()}/internal/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    throw new ApiError(401, "token verification failed");
  }
  if (res.status !== 200) {
    throw new ApiError(401, "invalid token");
  }
  const body = (await res.json()) as VerifyResponse;
  return { type: body.type, agencyId: body.agencyId, locationId: body.locationId };
}

interface AuthRequest {
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Location-scoped auth guard. Reads `Authorization: Bearer <token>`,
 * verifies it via control-api, and requires the token's locationId to
 * equal the path :locationId. Company tokens (no locationId) are rejected
 * for location-scoped routes.
 */
export async function requireLocation(req: AuthRequest, locationId: string): Promise<VerifiedToken> {
  const header = req.headers.authorization;
  const bearer = Array.isArray(header) ? header[0] : header;
  if (!bearer || !bearer.startsWith("Bearer ")) {
    throw new ApiError(401, "missing authorization token");
  }
  const token = bearer.slice("Bearer ".length).trim();
  if (!token) {
    throw new ApiError(401, "missing authorization token");
  }
  const verified = await verifyToken(token);
  if (!verified.locationId || verified.locationId !== locationId) {
    throw new ApiError(403, "token does not belong to this location");
  }
  return verified;
}
