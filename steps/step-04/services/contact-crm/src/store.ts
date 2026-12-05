/**
 * contact-crm store: Postgres access for crm.contacts + crm.contact_leads.
 * Every query filters on location_id. The upsert is the per-location dedupe:
 * UNIQUE(location_id, email) and UNIQUE(location_id, phone) plus the
 * contact_leads mapping (location_id, lead_id) -> contact_id, which makes
 * at-least-once NATS redelivery a no-op inside one transaction.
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

export interface Contact {
  id: string;
  locationId: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  pipelineStage: string;
  createdAt: string;
  updatedAt: string;
}

export interface LeadInput {
  locationId: string;
  leadId: string;
  email?: string | null;
  phone?: string | null;
  name?: string | null;
}

function rowToContact(row: any): Contact {
  return {
    id: row.id,
    locationId: row.location_id,
    email: row.email ?? null,
    phone: row.phone ?? null,
    name: row.name ?? null,
    pipelineStage: row.pipeline_stage,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const CONTACT_COLUMNS =
  "id, location_id, email, phone, name, pipeline_stage, created_at, updated_at";

export async function findContactById(
  pool: PoolLike,
  locationId: string,
  contactId: string,
): Promise<Contact | null> {
  const res = await pool.query(
    `SELECT ${CONTACT_COLUMNS} FROM crm.contacts WHERE id = $1 AND location_id = $2`,
    [contactId, locationId],
  );
  return res.rows.length > 0 ? rowToContact(res.rows[0]) : null;
}

export async function findContactByEmail(
  pool: PoolLike,
  locationId: string,
  email: string,
): Promise<Contact | null> {
  const res = await pool.query(
    `SELECT ${CONTACT_COLUMNS} FROM crm.contacts WHERE location_id = $1 AND email = $2`,
    [locationId, email],
  );
  return res.rows.length > 0 ? rowToContact(res.rows[0]) : null;
}

export async function findContactByPhone(
  pool: PoolLike,
  locationId: string,
  phone: string,
): Promise<Contact | null> {
  const res = await pool.query(
    `SELECT ${CONTACT_COLUMNS} FROM crm.contacts WHERE location_id = $1 AND phone = $2`,
    [locationId, phone],
  );
  return res.rows.length > 0 ? rowToContact(res.rows[0]) : null;
}

export async function findContactByLeadId(
  pool: PoolLike,
  locationId: string,
  leadId: string,
): Promise<Contact | null> {
  const res = await pool.query(
    `SELECT ${CONTACT_COLUMNS} FROM crm.contacts
       WHERE id = (SELECT contact_id FROM crm.contact_leads
                    WHERE location_id = $1 AND lead_id = $2)
         AND location_id = $1`,
    [locationId, leadId],
  );
  return res.rows.length > 0 ? rowToContact(res.rows[0]) : null;
}

async function findContactByPhoneOn(
  client: PoolClientLike,
  locationId: string,
  phone: string,
): Promise<Contact | null> {
  const res = await client.query(
    `SELECT ${CONTACT_COLUMNS} FROM crm.contacts WHERE location_id = $1 AND phone = $2`,
    [locationId, phone],
  );
  return res.rows.length > 0 ? rowToContact(res.rows[0]) : null;
}

export type UpsertOutcome = "created" | "updated" | "duplicate";

/**
 * Raised when a lead carries an identity conflict that retrying cannot fix
 * (e.g. its email belongs to contact A while its phone belongs to contact B).
 * The consumer routes these to the DLQ instead of nacking forever.
 */
export class UnretryableLeadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnretryableLeadError";
  }
}

/**
 * Upsert the contact for one lead, atomically with the lead->contact mapping.
 * Outcome: "duplicate" when this leadId was already processed (NATS redelivery),
 * "updated" when the contact already existed under the same email/phone,
 * "created" otherwise. Never creates two contacts for one leadId in one location.
 */
export async function upsertContactForLead(
  pool: PoolLike,
  input: LeadInput,
): Promise<{ contact: Contact; outcome: UpsertOutcome }> {
  if (!input.email && !input.phone) {
    throw new Error("upsertContactForLead: lead has neither email nor phone");
  }
  const client = await pool.connect();
  let wasUpdated = false;
  try {
    await client.query("BEGIN");
    const mapped = await client.query(
      "SELECT contact_id FROM crm.contact_leads WHERE location_id = $1 AND lead_id = $2",
      [input.locationId, input.leadId],
    );
    if (mapped.rows.length > 0) {
      const existing = await findContactByIdOn(client, input.locationId, mapped.rows[0].contact_id);
      if (existing) {
        await client.query("COMMIT");
        return { contact: existing, outcome: "duplicate" };
      }
      // Mapping exists but the contact row is gone (manual delete / bad data).
      // Drop the stale mapping in THIS transaction and continue with the
      // upsert below. The old code COMMITted then recursed, but nothing ever
      // deleted the mapping, so it recursed forever.
      await client.query(
        "DELETE FROM crm.contact_leads WHERE location_id = $1 AND lead_id = $2",
        [input.locationId, input.leadId],
      );
    }

    let contact: Contact;
    if (input.email) {
      try {
        const res = await client.query(
          `INSERT INTO crm.contacts (id, location_id, email, phone, name)
             VALUES (gen_random_uuid(), $1, $2, $3, $4)
             ON CONFLICT (location_id, email) DO UPDATE
               SET phone = COALESCE(EXCLUDED.phone, crm.contacts.phone),
                   name = COALESCE(EXCLUDED.name, crm.contacts.name),
                   updated_at = now()
             RETURNING ${CONTACT_COLUMNS}, (xmax = 0) AS inserted`,
          [input.locationId, input.email, input.phone ?? null, input.name ?? null],
        );
        contact = rowToContact(res.rows[0]);
        // xmax = 0 means this statement INSERTED the row; otherwise the
        // ON CONFLICT branch UPDATED an existing row. The label comes from
        // the write itself, not from a racy pre-check.
        wasUpdated = res.rows[0].inserted !== true;
      } catch (err: any) {
        if (err?.code !== "23505" || !input.phone) {
          throw err;
        }
        // The phone belongs to another contact in this location.
        // Merge precedence: phone is the identity anchor ONLY when the email
        // is not already owned by a different contact. If the email belongs
        // to contact A and the phone to contact B, that is a real identity
        // conflict — do not silently overwrite B's email (that would orphan
        // it and fork the identity); DLQ the lead instead.
        const emailOwner = await findContactByEmailOn(client, input.locationId, input.email);
        if (emailOwner) {
          throw new UnretryableLeadError(
            `email ${input.email} belongs to contact ${emailOwner.id} but phone ${input.phone} belongs to another contact in location ${input.locationId}`,
          );
        }
        const owner = await findContactByPhoneOn(client, input.locationId, input.phone);
        if (!owner) {
          throw err;
        }
        let merged;
        try {
          merged = await client.query(
            `UPDATE crm.contacts
                SET email = $1, name = COALESCE($2, crm.contacts.name), updated_at = now()
              WHERE id = $3 AND location_id = $4
              RETURNING ${CONTACT_COLUMNS}`,
            [input.email, input.name ?? null, owner.id, input.locationId],
          );
        } catch (updateErr: any) {
          if (updateErr?.code === "23505") {
            throw new UnretryableLeadError(
              `merge into phone owner ${owner.id} hit a unique conflict for lead ${input.leadId} in location ${input.locationId}`,
            );
          }
          throw updateErr;
        }
        contact = rowToContact(merged.rows[0]);
        wasUpdated = true;
      }
    } else {
      // Phone-only lead (no email).
      const res = await client.query(
        `INSERT INTO crm.contacts (id, location_id, email, phone, name)
           VALUES (gen_random_uuid(), $1, NULL, $2, $3)
           ON CONFLICT (location_id, phone) DO UPDATE
             SET name = COALESCE(EXCLUDED.name, crm.contacts.name),
                 updated_at = now()
           RETURNING ${CONTACT_COLUMNS}, (xmax = 0) AS inserted`,
        [input.locationId, input.phone ?? null, input.name ?? null],
      );
      contact = rowToContact(res.rows[0]);
      wasUpdated = res.rows[0].inserted !== true;
    }

    await client.query(
      `INSERT INTO crm.contact_leads (location_id, lead_id, contact_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [input.locationId, input.leadId, contact.id],
    );
    await client.query("COMMIT");
    return { contact, outcome: wasUpdated ? "updated" : "created" };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function findContactByIdOn(
  client: PoolClientLike,
  locationId: string,
  contactId: string,
): Promise<Contact | null> {
  const res = await client.query(
    `SELECT ${CONTACT_COLUMNS} FROM crm.contacts WHERE id = $1 AND location_id = $2`,
    [contactId, locationId],
  );
  return res.rows.length > 0 ? rowToContact(res.rows[0]) : null;
}

async function findContactByEmailOn(
  client: PoolClientLike,
  locationId: string,
  email: string,
): Promise<Contact | null> {
  const res = await client.query(
    `SELECT ${CONTACT_COLUMNS} FROM crm.contacts WHERE location_id = $1 AND email = $2`,
    [locationId, email],
  );
  return res.rows.length > 0 ? rowToContact(res.rows[0]) : null;
}
