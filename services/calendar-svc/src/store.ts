/**
 * calendar-svc store: Postgres access for calendar.appointments
 * (db/migrations/004_calendar.sql — used EXACTLY as migrated; no schema
 * invented here). Every query filters on location_id.
 *
 * Clash rule: an appointment clashes when its time range overlaps an
 * existing appointment for the SAME calendarId in the SAME location
 * (startsAt < existing endsAt AND endsAt > existing startsAt). Back-to-back
 * appointments (endsAt == next startsAt) do NOT clash. The
 * UNIQUE(location_id, calendar_id, starts_at) constraint is the second line
 * of defence for parallel same-slot bookings (one 201, one 409).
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

export interface Appointment {
  id: string;
  locationId: string;
  calendarId: string;
  contactId: string | null;
  startsAt: string;
  endsAt: string;
  status: string;
  createdAt: string;
}

export interface AppointmentInput {
  locationId: string;
  contactId: string | null;
  calendarId: string;
  startsAt: string;
  endsAt: string;
}

/** Raised when a booking overlaps an existing one for the same calendar. */
export class AppointmentClashError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppointmentClashError";
  }
}

function rowToAppointment(row: any): Appointment {
  return {
    id: row.id,
    locationId: row.location_id,
    calendarId: row.calendar_id,
    contactId: row.contact_id ?? null,
    startsAt: row.starts_at instanceof Date ? row.starts_at.toISOString() : String(row.starts_at),
    endsAt: row.ends_at instanceof Date ? row.ends_at.toISOString() : String(row.ends_at),
    status: row.status,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

const APPOINTMENT_COLUMNS =
  "id, location_id, calendar_id, contact_id, starts_at, ends_at, status, created_at";

export async function listAppointments(pool: PoolLike, locationId: string): Promise<Appointment[]> {
  const res = await pool.query(
    `SELECT ${APPOINTMENT_COLUMNS} FROM calendar.appointments
       WHERE location_id = $1 ORDER BY starts_at ASC`,
    [locationId],
  );
  return res.rows.map(rowToAppointment);
}

export async function createAppointment(
  pool: PoolLike,
  input: AppointmentInput,
): Promise<Appointment> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const clashing = await client.query(
      `SELECT id FROM calendar.appointments
          WHERE location_id = $1 AND calendar_id = $2
            AND starts_at < $3 AND ends_at > $4`,
      [input.locationId, input.calendarId, input.endsAt, input.startsAt],
    );
    if (clashing.rows.length > 0) {
      await client.query("ROLLBACK");
      throw new AppointmentClashError(
        `appointment clashes with an existing booking on calendar ${input.calendarId} in location ${input.locationId}`,
      );
    }
    let inserted;
    try {
      inserted = await client.query(
        `INSERT INTO calendar.appointments
             (id, location_id, calendar_id, contact_id, starts_at, ends_at, status)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'booked')
           RETURNING ${APPOINTMENT_COLUMNS}`,
        [input.locationId, input.calendarId, input.contactId, input.startsAt, input.endsAt],
      );
    } catch (err: any) {
      await client.query("ROLLBACK");
      // Parallel same-slot race: the UNIQUE(location_id, calendar_id,
      // starts_at) constraint fired. That is a clash, not a 500.
      if (err?.code === "23505") {
        throw new AppointmentClashError(
          `appointment clashes with an existing booking on calendar ${input.calendarId} in location ${input.locationId}`,
        );
      }
      throw err;
    }
    await client.query("COMMIT");
    return rowToAppointment(inserted.rows[0]);
  } catch (err) {
    // ROLLBACK already issued on the clash/23505 paths above; a failed
    // COMMIT/connection error still needs cleanup. Best effort only.
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function completeAppointment(
  pool: PoolLike,
  locationId: string,
  appointmentId: string,
): Promise<Appointment | null> {
  const res = await pool.query(
    `UPDATE calendar.appointments SET status = 'completed'
       WHERE id = $1 AND location_id = $2
       RETURNING ${APPOINTMENT_COLUMNS}`,
    [appointmentId, locationId],
  );
  return res.rows.length > 0 ? rowToAppointment(res.rows[0]) : null;
}
