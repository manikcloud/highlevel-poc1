/**
 * JetStream stream setup. Runs once at boot, before publishing.
 * Idempotent: existing streams are left alone. The APPTS stream must exist
 * for appointment.booked / appointment.completed publishes to land anywhere.
 */
import { connect, RetentionPolicy, StorageType } from "nats";
import { createLogger } from "@poc1/common";

const STREAMS: Array<{ name: string; subjects: string[] }> = [
  { name: "APPTS", subjects: ["appointment.booked", "appointment.completed"] },
];

export async function ensureStreams(): Promise<void> {
  const log = createLogger("calendar-svc");
  const url = process.env.NATS_URL;
  if (!url) {
    throw new Error("NATS_URL is not configured");
  }
  const nc = await connect({ servers: url });
  try {
    const jsm = await nc.jetstreamManager();
    for (const stream of STREAMS) {
      try {
        await jsm.streams.get(stream.name);
        log.info(`stream exists: ${stream.name}`);
      } catch {
        // get failed (usually: the stream does not exist). Create it; if a
        // concurrent boot created it first, "already exists" is fine.
        try {
          await jsm.streams.add({
            name: stream.name,
            subjects: stream.subjects,
            retention: RetentionPolicy.Limits,
            storage: StorageType.File,
          });
          log.info(`stream created: ${stream.name}`);
        } catch (addErr: any) {
          if (String(addErr?.message ?? "").includes("already exists")) {
            log.info(`stream exists: ${stream.name}`);
          } else {
            throw addErr;
          }
        }
      }
    }
  } finally {
    await nc.close();
  }
}
