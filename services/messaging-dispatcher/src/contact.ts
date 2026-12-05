/**
 * Contact lookup against contact-crm (CONTACT_CRM_URL).
 *
 * CONTRACT GAP (reported to the coordinator): contact-crm's contact routes
 * require a location token (requireLocation), and the contract defines no
 * service-to-service credential the dispatcher could present. The lookup
 * below therefore sends no Authorization header; in the current contract
 * it will 401 and the caller treats that as a failed lookup (retry per
 * the backoff policy, then DLQ + message.failed). If a service token is
 * ever introduced, it belongs here — a single place — and nowhere else.
 * A message that already carries a `to` address (fallback) is used when
 * the lookup fails, so the workflow-driven path still delivers.
 */

export interface ContactRef {
  id: string;
  locationId: string;
  email: string | null;
  phone: string | null;
  name: string | null;
}

export class ContactLookupError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ContactLookupError";
    this.status = status;
  }
}

function contactCrmBase(): string {
  const url = process.env.CONTACT_CRM_URL;
  if (!url) {
    throw new ContactLookupError("CONTACT_CRM_URL is not configured", 0);
  }
  return url.replace(/\/$/, "");
}

/**
 * Returns the contact, null when contact-crm answers 404, and throws
 * ContactLookupError on any other failure (401/403/5xx/network).
 */
export async function fetchContact(
  locationId: string,
  contactId: string,
  fetchImpl: typeof fetch = fetch,
  baseUrl?: string,
): Promise<ContactRef | null> {
  const base = baseUrl ?? contactCrmBase();
  let res: Response;
  try {
    res = await fetchImpl(
      `${base}/v1/locations/${encodeURIComponent(locationId)}/contacts/${encodeURIComponent(contactId)}`,
      { signal: AbortSignal.timeout(5000) },
    );
  } catch (err) {
    throw new ContactLookupError(
      `contact lookup failed: ${err instanceof Error ? err.message : String(err)}`,
      0,
    );
  }
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new ContactLookupError(`contact lookup returned ${res.status}`, res.status);
  }
  const body = (await res.json()) as { contact?: Record<string, unknown> };
  const c = body.contact ?? {};
  return {
    id: typeof c.id === "string" ? c.id : contactId,
    locationId: typeof c.locationId === "string" ? c.locationId : locationId,
    email: typeof c.email === "string" ? c.email : null,
    phone: typeof c.phone === "string" ? c.phone : null,
    name: typeof c.name === "string" ? c.name : null,
  };
}
